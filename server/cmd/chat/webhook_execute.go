package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"google.golang.org/protobuf/proto"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
)

const (
	webhookRateLimitPerMinute = 30
	webhookMaxEmbeds          = 10
	webhookMaxEmbedFields     = 25
	webhookMaxTitleLen        = 256
	webhookMaxDescriptionLen  = 4096
	webhookMaxFieldNameLen    = 256
	webhookMaxFieldValueLen   = 1024
	webhookMaxBodySize        = maxEncryptedContentSize // 64KB, same as messages
	webhookDeliveryKeepCount  = 25
	webhookMaxAuthorNameLen   = 256
	webhookMaxFooterLen       = 256
	// Trim a webhook's delivery log on about one delivery in this many.
	webhookDeliveryCleanupEvery = 10
)

// webhookExecuteRequest is the JSON body of a webhook POST.
type webhookExecuteRequest struct {
	Content   string         `json:"content"`
	Username  string         `json:"username,omitempty"`
	AvatarURL string         `json:"avatar_url,omitempty"`
	Embeds    []webhookEmbed `json:"embeds,omitempty"`

	// source is set by the GitHub path ("github"); senders can't set it.
	source string
}

type webhookEmbed struct {
	Title       string              `json:"title,omitempty"`
	Description string              `json:"description,omitempty"`
	URL         string              `json:"url,omitempty"`
	Color       *uint32             `json:"color,omitempty"` // nil = no color, 0 = black
	Author      *webhookEmbedAuthor `json:"author,omitempty"`
	Fields      []webhookEmbedField `json:"fields,omitempty"`
	// Icon names a status glyph from webhookEmbedIcons; the client draws it
	// in the embed's color.
	Icon string `json:"icon,omitempty"`
	// Footer is plain text shown small under the embed (not markdown).
	Footer string `json:"footer,omitempty"`
}

type webhookEmbedAuthor struct {
	Name    string `json:"name"`
	IconURL string `json:"icon_url,omitempty"`
	URL     string `json:"url,omitempty"`
	// GitHubUserID is the author's numeric GitHub user ID. Readers' clients
	// load the avatar from Meza's media service
	// (/media/ext/github-avatar/{id}), never from GitHub. Only the GitHub
	// path sets it; it is cleared from generic requests.
	GitHubUserID uint64 `json:"github_user_id,omitempty"`
}

// webhookEmbedIcons is the fixed vocabulary of embed icons.
var webhookEmbedIcons = map[string]bool{
	// GitHub events
	"commit": true, "branch": true, "tag": true, "deleted": true,
	"pull_request": true, "pull_request_draft": true, "pull_request_closed": true, "merged": true,
	"issue": true, "issue_closed": true, "issue_not_planned": true,
	"comment": true, "approved": true, "changes_requested": true, "review": true,
	"release": true, "star": true,
	// General status
	"success": true, "failure": true, "warning": true, "info": true,
}

type webhookEmbedField struct {
	Name   string `json:"name"`
	Value  string `json:"value"`
	Inline bool   `json:"inline,omitempty"`
}

// webhookMessageContent is the JSON stored in encrypted_content for webhook messages.
type webhookMessageContent struct {
	WebhookID   string         `json:"webhook_id"`
	WebhookName string         `json:"webhook_name"`
	Username    string         `json:"username,omitempty"`
	AvatarURL   string         `json:"avatar_url,omitempty"`
	Content     string         `json:"content,omitempty"`
	Embeds      []webhookEmbed `json:"embeds,omitempty"`
	// Source is "github" for messages formatted from GitHub events.
	Source string `json:"source,omitempty"`
}

// webhookBadTokenLogPerMinute caps how many wrong-token requests are logged
// per webhook per minute.
const webhookBadTokenLogPerMinute = 10

// handleWebhookExecute handles POST /webhooks/{webhookID}/{token}.
func (s *chatService) handleWebhookExecute(w http.ResponseWriter, r *http.Request) {
	start := time.Now()

	if r.Method != http.MethodPost {
		writeWebhookError(w, http.StatusMethodNotAllowed, "method_not_allowed", "only POST is allowed")
		return
	}

	// Parse URL: /webhooks/{webhookID}/{token}
	path := strings.TrimPrefix(r.URL.Path, "/webhooks/")
	parts := strings.SplitN(path, "/", 2)
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		writeWebhookError(w, http.StatusNotFound, "not_found", "invalid webhook URL")
		return
	}
	webhookID, submittedToken := parts[0], parts[1]
	sourceIP := webhookClientIP(r)

	webhook, ok := s.authenticateWebhook(w, r, webhookID, submittedToken)
	if !ok {
		return
	}

	// A webhook with a signing secret takes only signed deliveries, which the
	// generic path can't check. Without this, anyone holding a leaked /github
	// URL could skip the signature by posting here instead.
	if webhook.SigningSecret != "" {
		s.logDelivery(r.Context(), webhookID, false, "signature_required", "", sourceIP, "", time.Since(start))
		writeWebhookError(w, http.StatusUnauthorized, "signature_required",
			"this webhook has a signing secret; send signed deliveries to its /github URL")
		return
	}

	if s.checkRateLimit(r.Context(), "webhook_rate", webhookID, 60, webhookRateLimitPerMinute) != nil {
		s.logDelivery(r.Context(), webhookID, false, "rate_limited", "", sourceIP, "", time.Since(start))
		w.Header().Set("Retry-After", "60")
		writeWebhookError(w, http.StatusTooManyRequests, "rate_limited", "rate limit exceeded (30 per minute)")
		return
	}

	// Read and parse body.
	body, err := io.ReadAll(io.LimitReader(r.Body, webhookMaxBodySize+1))
	if err != nil {
		slog.Error("webhook execute: read body", "err", err)
		writeWebhookError(w, http.StatusInternalServerError, "internal_error", "failed to read body")
		return
	}
	if len(body) > webhookMaxBodySize {
		s.logDelivery(r.Context(), webhookID, false, "payload_too_large", truncateString(string(body), 500), sourceIP, "", time.Since(start))
		writeWebhookError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "request body exceeds 64KB")
		return
	}

	var req webhookExecuteRequest
	if err := json.Unmarshal(body, &req); err != nil {
		s.logDelivery(r.Context(), webhookID, false, "invalid_payload", truncateString(string(body), 500), sourceIP, "", time.Since(start))
		writeWebhookError(w, http.StatusBadRequest, "invalid_payload", "invalid JSON body")
		return
	}

	// Validate: need at least content or one embed.
	if strings.TrimSpace(req.Content) == "" && len(req.Embeds) == 0 {
		s.logDelivery(r.Context(), webhookID, false, "invalid_payload", truncateString(string(body), 500), sourceIP, "", time.Since(start))
		writeWebhookError(w, http.StatusBadRequest, "invalid_payload", "content or at least one embed is required")
		return
	}

	// Avatars by GitHub user ID are for GitHub's own events.
	for i := range req.Embeds {
		if req.Embeds[i].Author != nil {
			req.Embeds[i].Author.GitHubUserID = 0
		}
	}

	if err := validateWebhookPayload(&req); err != nil {
		s.logDelivery(r.Context(), webhookID, false, "invalid_payload", truncateString(string(body), 500), sourceIP, "", time.Since(start))
		writeWebhookError(w, http.StatusBadRequest, "invalid_payload", err.Error())
		return
	}

	msg, err := s.postWebhookMessage(r.Context(), webhook, &req)
	if err != nil {
		slog.Error("webhook execute: post message", "err", err)
		s.logDelivery(r.Context(), webhookID, false, "internal_error", truncateString(string(body), 500), sourceIP, "", time.Since(start))
		writeWebhookError(w, http.StatusInternalServerError, "internal_error", "failed to create message")
		return
	}

	// Log successful delivery.
	s.logDelivery(r.Context(), webhookID, true, "", truncateString(string(body), 500), sourceIP, msg.MessageID, time.Since(start))

	writeWebhookPosted(w, msg)
}

// authenticateWebhook looks up a webhook and checks the URL token in constant
// time. On failure it has already written the error response.
func (s *chatService) authenticateWebhook(w http.ResponseWriter, r *http.Request, webhookID, submittedToken string) (*models.Webhook, bool) {
	start := time.Now()
	webhook, err := s.webhookStore.GetWebhookWithToken(r.Context(), webhookID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeWebhookError(w, http.StatusNotFound, "webhook_not_found", "webhook not found")
			return nil, false
		}
		slog.Error("webhook execute: get webhook", "err", err, "webhook_id", webhookID)
		writeWebhookError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return nil, false
	}

	submittedHash := store.HashWebhookToken(submittedToken)
	if subtle.ConstantTimeCompare(submittedHash, webhook.TokenHash) != 1 {
		// Logged so settings can say an old or wrong URL is in use. Capped
		// per webhook, so someone who knows only the webhook ID can't flush
		// its real deliveries out of the log.
		if s.checkRateLimit(r.Context(), "webhook_badtoken", webhookID, 60, webhookBadTokenLogPerMinute) == nil {
			s.logDelivery(r.Context(), webhookID, false, "invalid_token", "", webhookClientIP(r), "", time.Since(start))
		}
		writeWebhookError(w, http.StatusUnauthorized, "invalid_token", "invalid webhook token")
		return nil, false
	}
	return webhook, true
}

// postWebhookMessage stores a validated webhook request as an unencrypted
// MESSAGE_TYPE_WEBHOOK message and publishes it to the channel.
func (s *chatService) postWebhookMessage(ctx context.Context, webhook *models.Webhook, req *webhookExecuteRequest) (*models.Message, error) {
	username := req.Username
	if username == "" {
		username = webhook.Name
	}
	avatarURL := req.AvatarURL
	if avatarURL == "" {
		avatarURL = webhook.AvatarURL
	}

	content := webhookMessageContent{
		WebhookID:   webhook.ID,
		WebhookName: webhook.Name,
		Username:    username,
		AvatarURL:   avatarURL,
		Content:     req.Content,
		Embeds:      req.Embeds,
		Source:      req.source,
	}
	// Without a signer the raw URLs are stored, and left out of what readers
	// get (webhookContentForReaders) until there is one.
	if s.imageSigner != nil {
		s.proxyWebhookImages(&content)
	}
	contentBytes, err := json.Marshal(content)
	if err != nil {
		return nil, fmt.Errorf("marshal content: %w", err)
	}

	msg := &models.Message{
		ChannelID:        webhook.ChannelID,
		MessageID:        models.NewID(),
		AuthorID:         webhook.ID, // webhook ID as author — client detects via type=6
		EncryptedContent: contentBytes,
		KeyVersion:       0, // unencrypted
		Type:             6, // MESSAGE_TYPE_WEBHOOK
		CreatedAt:        time.Now(),
	}
	if err := s.messageStore.InsertMessage(ctx, msg); err != nil {
		return nil, fmt.Errorf("insert message: %w", err)
	}

	// Publish to NATS for real-time delivery.
	event := &v1.Event{
		Type: v1.EventType_EVENT_TYPE_MESSAGE_CREATE,
		Payload: &v1.Event_MessageCreate{
			MessageCreate: s.messageToProto(msg, nil),
		},
	}
	eventBytes, err := proto.Marshal(event)
	if err != nil {
		slog.Error("webhook execute: marshal event", "err", err)
	} else if err := s.nc.Publish(subjects.DeliverChannel(webhook.ChannelID), eventBytes); err != nil {
		slog.Error("webhook execute: publish event", "err", err)
	}
	return msg, nil
}

func (s *chatService) logDelivery(ctx context.Context, webhookID string, success bool, errorCode, bodyPreview, sourceIP, messageID string, latency time.Duration) *models.WebhookDelivery {
	delivery := &models.WebhookDelivery{
		ID:                 models.NewID(),
		WebhookID:          webhookID,
		Success:            success,
		ErrorCode:          errorCode,
		RequestBodyPreview: bodyPreview,
		MessageID:          messageID,
		SourceIP:           sourceIP,
		LatencyMs:          int(latency.Milliseconds()),
		CreatedAt:          time.Now(),
	}
	if err := s.webhookStore.InsertDelivery(ctx, delivery); err != nil {
		slog.Warn("failed to log webhook delivery", "err", err, "webhook_id", webhookID)
	}

	// Best-effort cleanup of old deliveries. Busy GitHub webhooks log every
	// delivery, ignored ones included, so trim on a sample rather than after
	// each insert; ListDeliveries returns the newest 25 either way.
	if rand.IntN(webhookDeliveryCleanupEvery) != 0 {
		return delivery
	}
	go func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := s.webhookStore.CleanupOldDeliveries(cleanCtx, webhookID, webhookDeliveryKeepCount); err != nil {
			slog.Warn("cleanup old deliveries", "err", err, "webhook_id", webhookID)
		}
	}()
	return delivery
}

// validateExternalURL validates that a URL is a well-formed HTTPS URL.
func validateExternalURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("invalid URL: %w", err)
	}
	if u.Scheme != "https" {
		return fmt.Errorf("must use HTTPS")
	}
	if u.Host == "" {
		return fmt.Errorf("missing host")
	}
	if u.User != nil {
		return fmt.Errorf("userinfo not allowed")
	}
	return nil
}

func validateWebhookPayload(req *webhookExecuteRequest) error {
	// Content length (use same limit as regular messages: count bytes, not runes).
	if len(req.Content) > maxEncryptedContentSize {
		return fmt.Errorf("content exceeds maximum length")
	}

	// Sanitize content.
	if strings.ContainsRune(req.Content, 0) {
		return fmt.Errorf("content contains invalid characters")
	}

	// Username validation.
	if req.Username != "" {
		if utf8.RuneCountInString(req.Username) > maxWebhookNameLen {
			return fmt.Errorf("username exceeds %d characters", maxWebhookNameLen)
		}
		if strings.ContainsRune(req.Username, 0) {
			return fmt.Errorf("username contains invalid characters")
		}
	}

	// Avatar URL validation.
	if req.AvatarURL != "" {
		if len(req.AvatarURL) > 2048 {
			return fmt.Errorf("avatar_url exceeds 2048 characters")
		}
		if err := validateExternalURL(req.AvatarURL); err != nil {
			return fmt.Errorf("avatar_url: %w", err)
		}
	}

	// Embeds validation.
	if len(req.Embeds) > webhookMaxEmbeds {
		return fmt.Errorf("maximum %d embeds allowed", webhookMaxEmbeds)
	}
	for i, embed := range req.Embeds {
		// Reject empty embeds.
		if embed.Title == "" && embed.Description == "" && embed.URL == "" && len(embed.Fields) == 0 {
			return fmt.Errorf("embed[%d] must have at least one of title, description, url, or fields", i)
		}

		// Null byte checks.
		if strings.ContainsRune(embed.Title, 0) {
			return fmt.Errorf("embed[%d].title contains invalid characters", i)
		}
		if strings.ContainsRune(embed.Description, 0) {
			return fmt.Errorf("embed[%d].description contains invalid characters", i)
		}
		if strings.ContainsRune(embed.URL, 0) {
			return fmt.Errorf("embed[%d].url contains invalid characters", i)
		}

		if utf8.RuneCountInString(embed.Title) > webhookMaxTitleLen {
			return fmt.Errorf("embed[%d].title exceeds %d characters", i, webhookMaxTitleLen)
		}
		if utf8.RuneCountInString(embed.Description) > webhookMaxDescriptionLen {
			return fmt.Errorf("embed[%d].description exceeds %d characters", i, webhookMaxDescriptionLen)
		}
		if embed.URL != "" {
			if len(embed.URL) > 2048 {
				return fmt.Errorf("embed[%d].url exceeds 2048 characters", i)
			}
			if err := validateExternalURL(embed.URL); err != nil {
				return fmt.Errorf("embed[%d].url: %w", i, err)
			}
		}
		if embed.Color != nil && *embed.Color > 0xFFFFFF {
			return fmt.Errorf("embed[%d].color must be a 24-bit RGB value", i)
		}
		if embed.Icon != "" && !webhookEmbedIcons[embed.Icon] {
			return fmt.Errorf("embed[%d].icon %q is not a known icon", i, truncateString(embed.Icon, 32))
		}
		if utf8.RuneCountInString(embed.Footer) > webhookMaxFooterLen {
			return fmt.Errorf("embed[%d].footer exceeds %d characters", i, webhookMaxFooterLen)
		}
		if strings.ContainsRune(embed.Footer, 0) {
			return fmt.Errorf("embed[%d].footer contains invalid characters", i)
		}

		// Author validation.
		if embed.Author != nil {
			if embed.Author.Name == "" {
				return fmt.Errorf("embed[%d].author.name is required", i)
			}
			if utf8.RuneCountInString(embed.Author.Name) > webhookMaxAuthorNameLen {
				return fmt.Errorf("embed[%d].author.name exceeds %d characters", i, webhookMaxAuthorNameLen)
			}
			if strings.ContainsRune(embed.Author.Name, 0) {
				return fmt.Errorf("embed[%d].author.name contains invalid characters", i)
			}
			if embed.Author.IconURL != "" {
				if len(embed.Author.IconURL) > 2048 {
					return fmt.Errorf("embed[%d].author.icon_url exceeds 2048 characters", i)
				}
				if strings.ContainsRune(embed.Author.IconURL, 0) {
					return fmt.Errorf("embed[%d].author.icon_url contains invalid characters", i)
				}
				if err := validateExternalURL(embed.Author.IconURL); err != nil {
					return fmt.Errorf("embed[%d].author.icon_url: %w", i, err)
				}
			}
			if embed.Author.URL != "" {
				if len(embed.Author.URL) > 2048 {
					return fmt.Errorf("embed[%d].author.url exceeds 2048 characters", i)
				}
				if strings.ContainsRune(embed.Author.URL, 0) {
					return fmt.Errorf("embed[%d].author.url contains invalid characters", i)
				}
				if err := validateExternalURL(embed.Author.URL); err != nil {
					return fmt.Errorf("embed[%d].author.url: %w", i, err)
				}
			}
		}

		if len(embed.Fields) > webhookMaxEmbedFields {
			return fmt.Errorf("embed[%d] exceeds maximum %d fields", i, webhookMaxEmbedFields)
		}
		for j, field := range embed.Fields {
			if field.Name == "" {
				return fmt.Errorf("embed[%d].fields[%d].name is required", i, j)
			}
			if strings.ContainsRune(field.Name, 0) {
				return fmt.Errorf("embed[%d].fields[%d].name contains invalid characters", i, j)
			}
			if strings.ContainsRune(field.Value, 0) {
				return fmt.Errorf("embed[%d].fields[%d].value contains invalid characters", i, j)
			}
			if utf8.RuneCountInString(field.Name) > webhookMaxFieldNameLen {
				return fmt.Errorf("embed[%d].fields[%d].name exceeds %d characters", i, j, webhookMaxFieldNameLen)
			}
			if utf8.RuneCountInString(field.Value) > webhookMaxFieldValueLen {
				return fmt.Errorf("embed[%d].fields[%d].value exceeds %d characters", i, j, webhookMaxFieldValueLen)
			}
		}
	}

	return nil
}

func writeWebhookError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]string{"code": code, "message": message})
}

// writeWebhookPosted writes the success response of both execute paths.
func writeWebhookPosted(w http.ResponseWriter, msg *models.Message) {
	writeJSON(w, http.StatusOK, map[string]string{
		"message_id": msg.MessageID,
		"created_at": msg.CreatedAt.Format(time.RFC3339Nano),
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func webhookClientIP(r *http.Request) string {
	if cfIP := r.Header.Get("CF-Connecting-IP"); cfIP != "" {
		if parsed := net.ParseIP(strings.TrimSpace(cfIP)); parsed != nil {
			return parsed.String()
		}
	}
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		if comma := strings.IndexByte(xff, ','); comma != -1 {
			xff = xff[:comma]
		}
		if parsed := net.ParseIP(strings.TrimSpace(xff)); parsed != nil {
			return parsed.String()
		}
	}
	ip, _, _ := net.SplitHostPort(r.RemoteAddr)
	if ip == "" {
		ip = r.RemoteAddr
	}
	return ip
}

func truncateString(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen]
}
