package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/mezalabs/meza/internal/models"
)

const (
	// githubMaxBodySize caps GitHub deliveries. GitHub allows up to 25 MB;
	// pushes and pull requests with large bodies or commit lists exceed the
	// generic path's 64 KB. Only the derived message is stored.
	githubMaxBodySize = 5 << 20

	// githubRateLimitPerMinute applies to messages posted from GitHub
	// deliveries. Ignored events (ping, check runs, successful CI) don't
	// count. GitHub doesn't retry failed deliveries, so a 429 loses the event:
	// the limit sits well above a busy repository's alert rate.
	githubRateLimitPerMinute = 120

	// githubMaxSummaryRunes caps the delivery-log line built from sender
	// input (the event header and the payload's action).
	githubMaxSummaryRunes = 200
)

// githubBodySlots bounds how many GitHub bodies are read and decoded at once,
// so concurrent large deliveries hold at most cap × githubMaxBodySize in
// memory. Later requests wait for a slot (GitHub allows 10 s per delivery).
var githubBodySlots = make(chan struct{}, 8)

// githubEventPattern matches X-GitHub-Event values ("pull_request_review").
var githubEventPattern = regexp.MustCompile(`^[a-z_]{1,64}$`)

// handleGitHubWebhook handles POST /webhooks/{webhookID}/{token}/github: a
// GitHub repository or organization webhook, converted into a webhook message.
//
// Unsupported events and actions get a 2xx, as on Discord's and Zulip's
// equivalents; GitHub would otherwise mark the webhook as failing. When the
// webhook has a signing secret, every delivery must carry a valid
// X-Hub-Signature-256.
func (s *chatService) handleGitHubWebhook(w http.ResponseWriter, r *http.Request) {
	start := time.Now()

	if r.Method != http.MethodPost {
		writeWebhookError(w, http.StatusMethodNotAllowed, "method_not_allowed", "only POST is allowed")
		return
	}

	webhookID, submittedToken := r.PathValue("webhookID"), r.PathValue("token")
	sourceIP := webhookClientIP(r)

	webhook, ok := s.authenticateWebhook(w, r, webhookID, submittedToken)
	if !ok {
		return
	}

	event := r.Header.Get("X-GitHub-Event")
	delivery := r.Header.Get("X-GitHub-Delivery")
	logResult := func(success bool, code, summary, messageID string) {
		summary = ellipsize(strings.ToValidUTF8(summary, "\uFFFD"), githubMaxSummaryRunes)
		s.logDelivery(r.Context(), webhookID, success, code, summary, sourceIP, messageID, time.Since(start))
	}
	logFail := func(code, summary string) { logResult(false, code, summary, "") }

	if !githubEventPattern.MatchString(event) {
		logFail("invalid_payload", "missing or malformed X-GitHub-Event header")
		writeWebhookError(w, http.StatusBadRequest, "invalid_payload", "missing or malformed X-GitHub-Event header")
		return
	}

	// Events that never post are acknowledged without reading the body. ping
	// goes on, so GitHub's test delivery checks the signature.
	if _, formatted := githubFormatters[event]; !formatted && event != "ping" {
		summary := ignored(event, "", "").Summary
		logResult(true, "", summary, "")
		writeJSON(w, http.StatusOK, map[string]any{"ignored": true, "summary": summary})
		return
	}

	select {
	case githubBodySlots <- struct{}{}:
		defer func() { <-githubBodySlots }()
	case <-r.Context().Done():
		return
	}

	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, githubMaxBodySize))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			logFail("payload_too_large", event+" · "+fmt.Sprintf("body over %d MB", githubMaxBodySize>>20))
			writeWebhookError(w, http.StatusRequestEntityTooLarge, "payload_too_large",
				fmt.Sprintf("request body exceeds %dMB", githubMaxBodySize>>20))
			return
		}
		slog.Warn("github webhook: read body", "err", err, "webhook_id", webhookID)
		writeWebhookError(w, http.StatusBadRequest, "invalid_payload", "failed to read body")
		return
	}

	if webhook.SigningSecret != "" &&
		!validGitHubSignature(webhook.SigningSecret, body, r.Header.Get("X-Hub-Signature-256")) {
		logFail("invalid_signature", event+" · "+"signature missing or wrong")
		writeWebhookError(w, http.StatusUnauthorized, "invalid_signature", "X-Hub-Signature-256 is missing or does not match the webhook secret")
		return
	}

	payload, err := decodeGitHubPayload(r.Header.Get("Content-Type"), body)
	if err != nil {
		logFail("invalid_payload", event+" · "+err.Error())
		writeWebhookError(w, http.StatusBadRequest, "invalid_payload", err.Error())
		return
	}

	s.nameGitHubWebhook(r.Context(), webhook, payload)

	out := formatGitHubEvent(event, payload, githubFormatOptions{IncludeExcerpts: webhook.IncludeExcerpts})
	if !out.Post {
		logResult(true, "", out.Summary, "")
		writeJSON(w, http.StatusOK, map[string]any{"ignored": true, "summary": out.Summary})
		return
	}

	if err := validateWebhookPayload(&out.Message); err != nil {
		// A formatter bug, not the sender's: the fixtures test against this.
		slog.Error("github webhook: formatted message invalid", "err", err, "event", event, "delivery", delivery)
		logFail("internal_error", out.Summary)
		writeWebhookError(w, http.StatusInternalServerError, "internal_error", "failed to format event")
		return
	}

	if s.checkRateLimit(r.Context(), "webhook_rate:github", webhookID, 60, githubRateLimitPerMinute) != nil {
		logFail("rate_limited", out.Summary)
		w.Header().Set("Retry-After", "60")
		writeWebhookError(w, http.StatusTooManyRequests, "rate_limited",
			fmt.Sprintf("rate limit exceeded (%d messages per minute)", githubRateLimitPerMinute))
		return
	}

	msg, err := s.postWebhookMessage(r.Context(), webhook, &out.Message)
	if err != nil {
		slog.Error("github webhook: post message", "err", err, "delivery", delivery)
		logFail("internal_error", out.Summary)
		writeWebhookError(w, http.StatusInternalServerError, "internal_error", "failed to create message")
		return
	}

	logResult(true, "", out.Summary, msg.MessageID)
	writeWebhookPosted(w, msg)
}

// githubDefaultWebhookName is what a GitHub webhook is called until its
// first delivery says which repository or organization it belongs to.
const githubDefaultWebhookName = "GitHub"

// nameGitHubWebhook renames a GitHub webhook that still has the default name
// after the repository or organization in a delivery, normally the ping that
// GitHub sends when the webhook is added. A name someone chose is never
// touched: the store renames only while the name is still the default.
func (s *chatService) nameGitHubWebhook(ctx context.Context, webhook *models.Webhook, p *ghPayload) {
	if webhook.Source != "github" || webhook.Name != githubDefaultWebhookName {
		return
	}
	var name string
	switch {
	case p.Repository != nil && p.Repository.FullName != "":
		name = p.Repository.FullName
	case p.Organization != nil && p.Organization.Login != "":
		name = p.Organization.Login
	default:
		return
	}
	name = ellipsize(strings.ToValidUTF8(name, "\uFFFD"), maxWebhookNameLen)
	if validateWebhookName(name) != nil {
		return
	}
	renamed, err := s.webhookStore.RenameWebhookFrom(ctx, webhook.ID, githubDefaultWebhookName, name)
	if err != nil {
		slog.Warn("github webhook: name from delivery", "err", err, "webhook_id", webhook.ID)
		return
	}
	if renamed {
		webhook.Name = name
	}
}

// validGitHubSignature checks X-Hub-Signature-256 ("sha256=<hex HMAC>") over
// the raw body, in constant time.
func validGitHubSignature(secret string, body []byte, header string) bool {
	hexSig, ok := strings.CutPrefix(header, "sha256=")
	if !ok {
		return false
	}
	got, err := hex.DecodeString(hexSig)
	if err != nil || len(got) != sha256.Size {
		return false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	return hmac.Equal(got, mac.Sum(nil))
}

// decodeGitHubPayload decodes a delivery in either of GitHub's content types:
// application/json, or application/x-www-form-urlencoded (GitHub's default)
// with the JSON in the "payload" field.
func decodeGitHubPayload(contentType string, body []byte) (*ghPayload, error) {
	mediaType, _, _ := mime.ParseMediaType(contentType)
	if mediaType == "application/x-www-form-urlencoded" {
		form, err := url.ParseQuery(string(body))
		if err != nil {
			return nil, errors.New("invalid form body")
		}
		body = []byte(form.Get("payload"))
		if len(body) == 0 {
			return nil, errors.New("form body has no payload field")
		}
	}
	var p ghPayload
	if err := json.Unmarshal(body, &p); err != nil {
		return nil, errors.New("invalid JSON body")
	}
	return &p, nil
}
