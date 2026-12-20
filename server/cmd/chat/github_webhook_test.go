package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// mockWebhookStore keeps webhooks and deliveries in memory. It implements
// only what the execute paths call; the embedded nil interface panics on
// anything else, which would show a test reaching further than intended.
type mockWebhookStore struct {
	store.WebhookStorer
	mu         sync.Mutex
	webhooks   map[string]*models.Webhook
	deliveries []*models.WebhookDelivery
}

func (m *mockWebhookStore) add(w *models.Webhook) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.webhooks[w.ID] = w
}

func (m *mockWebhookStore) GetWebhookWithToken(_ context.Context, id string) (*models.Webhook, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	w, ok := m.webhooks[id]
	if !ok {
		return nil, store.ErrNotFound
	}
	cp := *w
	return &cp, nil
}

func (m *mockWebhookStore) InsertDelivery(_ context.Context, d *models.WebhookDelivery) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.deliveries = append(m.deliveries, d)
	return nil
}

func (m *mockWebhookStore) RenameWebhookFrom(_ context.Context, id, from, to string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	w, ok := m.webhooks[id]
	if !ok || w.Name != from {
		return false, nil
	}
	w.Name = to
	return true, nil
}

func (m *mockWebhookStore) name(id string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.webhooks[id].Name
}

func (m *mockWebhookStore) CleanupOldDeliveries(context.Context, string, int) error { return nil }

func (m *mockWebhookStore) lastDelivery(t *testing.T) *models.WebhookDelivery {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.deliveries) == 0 {
		t.Fatal("no delivery logged")
	}
	return m.deliveries[len(m.deliveries)-1]
}

type githubTestEnv struct {
	svc      *chatService
	srv      *httptest.Server
	hooks    *mockWebhookStore
	messages *mockMessageStore
	id       string
	token    string
	secret   string
}

const testChannelID = "01TESTCHANNEL0000000000000"

func setupGitHubWebhookTest(t *testing.T, secret string) *githubTestEnv {
	t.Helper()
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { rdb.Close() })

	roleStore := newMockRoleStore()
	messages := newMockMessageStore()
	hooks := &mockWebhookStore{webhooks: map[string]*models.Webhook{}}

	svc := newTestChatService(chatServiceConfig{
		ChatStore:               newMockChatStore(roleStore),
		MessageStore:            messages,
		InviteStore:             newMockInviteStore(),
		RoleStore:               roleStore,
		BanStore:                newMockBanStore(),
		PinStore:                newMockPinStore(),
		EmojiStore:              &mockEmojiStore{},
		MediaStore:              newMockMediaStore(),
		PermissionOverrideStore: &mockPermissionOverrideStore{},
		WebhookStore:            hooks,
		NC:                      testutil.StartTestNATS(t),
		RDB:                     rdb,
		PermCache:               permissions.NewCache(nil),
	})

	token, hash, err := store.GenerateWebhookToken()
	if err != nil {
		t.Fatal(err)
	}
	id := models.NewID()
	hooks.add(&models.Webhook{
		ID: id, ChannelID: testChannelID, ServerID: "01TESTSERVER00000000000000",
		Name: "GitHub", TokenHash: hash, SigningSecret: secret,
	})

	mux := http.NewServeMux()
	registerWebhookRoutes(mux, svc)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	return &githubTestEnv{svc: svc, srv: srv, hooks: hooks, messages: messages, id: id, token: token, secret: secret}
}

func (e *githubTestEnv) githubURL() string {
	return fmt.Sprintf("%s/webhooks/%s/%s/github", e.srv.URL, e.id, e.token)
}

func githubSign(secret string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

// deliver posts a GitHub delivery, signed with the env's secret when sign is set.
func (e *githubTestEnv) deliver(t *testing.T, event string, body []byte, sign bool, header ...string) (*http.Response, map[string]any) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, e.githubURL(), bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if event != "" {
		req.Header.Set("X-GitHub-Event", event)
	}
	req.Header.Set("X-GitHub-Delivery", "72d3162e-cc78-11e3-81ab-4c9367dc0958")
	if sign {
		req.Header.Set("X-Hub-Signature-256", githubSign(e.secret, body))
	}
	for i := 0; i+1 < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp, out
}

func (e *githubTestEnv) messageCount() int {
	e.messages.mu.Lock()
	defer e.messages.mu.Unlock()
	return len(e.messages.messages[testChannelID])
}

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "github", name))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestGitHubWebhookPostsSignedPush(t *testing.T) {
	env := setupGitHubWebhookTest(t, "s3cret-test-secret")
	body := fixture(t, "push.with-new-branch.json")

	resp, out := env.deliver(t, "push", body, true)
	if resp.StatusCode != http.StatusOK || out["message_id"] == nil {
		t.Fatalf("status %d, body %v", resp.StatusCode, out)
	}
	if env.messageCount() != 1 {
		t.Fatalf("messages = %d, want 1", env.messageCount())
	}

	// Only the derived message is stored: nothing from the raw payload that
	// the formatter doesn't use.
	stored := env.messages.messages[testChannelID][0]
	if stored.Type != 6 || stored.KeyVersion != 0 {
		t.Errorf("stored type %d key version %d, want webhook message (6, 0)", stored.Type, stored.KeyVersion)
	}
	for _, raw := range []string{"tree_id", "users.noreply.github.com", "node_id", "avatars.githubusercontent.com"} {
		if bytes.Contains(stored.EncryptedContent, []byte(raw)) {
			t.Errorf("stored message contains raw payload data %q", raw)
		}
	}
	var content webhookMessageContent
	if err := json.Unmarshal(stored.EncryptedContent, &content); err != nil {
		t.Fatal(err)
	}
	if content.WebhookID != env.id || len(content.Embeds) != 1 || content.Embeds[0].Title != "1 new commit" ||
		content.Embeds[0].Footer != "Codertocat/Hello-World · master" || content.Embeds[0].Icon != "commit" ||
		content.Embeds[0].Author == nil || content.Embeds[0].Author.GitHubUserID != 21031067 || content.Source != "github" {
		t.Errorf("unexpected content: %+v", content)
	}

	d := env.hooks.lastDelivery(t)
	if !d.Success || d.MessageID == "" || d.RequestBodyPreview != "push · master · 1 commit" {
		t.Errorf("delivery = %+v, want success with summary preview", d)
	}
}

func TestGitHubWebhookSignature(t *testing.T) {
	env := setupGitHubWebhookTest(t, "s3cret-test-secret")
	body := fixture(t, "push.with-new-branch.json")

	cases := []struct {
		name   string
		header string
	}{
		{"missing", ""},
		{"wrong secret", githubSign("other-secret", body)},
		{"sha1 only", "sha1=" + strings.Repeat("0", 40)},
		{"not hex", "sha256=zz"},
		{"truncated", githubSign(env.secret, body)[:20]},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var hdr []string
			if tc.header != "" {
				hdr = []string{"X-Hub-Signature-256", tc.header}
			}
			resp, out := env.deliver(t, "push", body, false, hdr...)
			if resp.StatusCode != http.StatusUnauthorized || out["code"] != "invalid_signature" {
				t.Fatalf("status %d, body %v; want 401 invalid_signature", resp.StatusCode, out)
			}
			if d := env.hooks.lastDelivery(t); d.Success || d.ErrorCode != "invalid_signature" {
				t.Errorf("delivery = %+v", d)
			}
		})
	}

	// A body altered after signing fails too.
	sig := githubSign(env.secret, body)
	tampered := bytes.Replace(body, []byte("Initial commit"), []byte("Initial commjt"), 1)
	resp, _ := env.deliver(t, "push", tampered, false, "X-Hub-Signature-256", sig)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("tampered body: status %d, want 401", resp.StatusCode)
	}
	if env.messageCount() != 0 {
		t.Errorf("messages = %d, want 0", env.messageCount())
	}
}

func TestGitHubWebhookWithoutSecretAcceptsUnsigned(t *testing.T) {
	env := setupGitHubWebhookTest(t, "")
	resp, _ := env.deliver(t, "push", fixture(t, "push.with-new-branch.json"), false)
	if resp.StatusCode != http.StatusOK || env.messageCount() != 1 {
		t.Fatalf("status %d, messages %d", resp.StatusCode, env.messageCount())
	}
}

func TestGitHubWebhookPingAndIgnoredEvents(t *testing.T) {
	env := setupGitHubWebhookTest(t, "s3cret-test-secret")

	for _, tc := range []struct {
		event, fixture, summary string
	}{
		{"ping", "ping.json", "ping · ok · Octocoders/Hello-World"},
		{"workflow_run", "workflow_run.completed.json", "workflow_run.completed · ignored (success)"},
		{"fork", "star.created.json", "fork · ignored"},
	} {
		resp, out := env.deliver(t, tc.event, fixture(t, tc.fixture), true)
		if resp.StatusCode != http.StatusOK || out["ignored"] != true {
			t.Errorf("%s: status %d, body %v; want 200 ignored", tc.event, resp.StatusCode, out)
		}
		if d := env.hooks.lastDelivery(t); !d.Success || d.MessageID != "" || d.RequestBodyPreview != tc.summary {
			t.Errorf("%s: delivery = %+v, want success %q", tc.event, d, tc.summary)
		}
	}
	if env.messageCount() != 0 {
		t.Errorf("messages = %d, want 0", env.messageCount())
	}
}

func TestGitHubWebhookFormEncoded(t *testing.T) {
	env := setupGitHubWebhookTest(t, "s3cret-test-secret")
	form := []byte(url.Values{"payload": {string(fixture(t, "pull_request.opened.json"))}}.Encode())
	resp, out := env.deliver(t, "pull_request", form, true, "Content-Type", "application/x-www-form-urlencoded")
	if resp.StatusCode != http.StatusOK || out["message_id"] == nil {
		t.Fatalf("status %d, body %v", resp.StatusCode, out)
	}
}

func TestGitHubWebhookBadRequests(t *testing.T) {
	env := setupGitHubWebhookTest(t, "s3cret-test-secret")

	resp, out := env.deliver(t, "", fixture(t, "ping.json"), true)
	if resp.StatusCode != http.StatusBadRequest || out["code"] != "invalid_payload" {
		t.Errorf("missing event: status %d, body %v", resp.StatusCode, out)
	}

	resp, out = env.deliver(t, "push", []byte("{not json"), true)
	if resp.StatusCode != http.StatusBadRequest || out["code"] != "invalid_payload" {
		t.Errorf("bad JSON: status %d, body %v", resp.StatusCode, out)
	}

	// Wrong token: the GitHub route authenticates like the generic one.
	req, _ := http.NewRequest(http.MethodPost,
		fmt.Sprintf("%s/webhooks/%s/%s/github", env.srv.URL, env.id, "wrong-token"), strings.NewReader("{}"))
	req.Header.Set("X-GitHub-Event", "ping")
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	r.Body.Close()
	if r.StatusCode != http.StatusUnauthorized {
		t.Errorf("wrong token: status %d, want 401", r.StatusCode)
	}

	// GET is not allowed.
	r, err = http.Get(env.githubURL())
	if err != nil {
		t.Fatal(err)
	}
	r.Body.Close()
	if r.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("GET: status %d, want 405", r.StatusCode)
	}
}

func TestGitHubWebhookSizeLimit(t *testing.T) {
	env := setupGitHubWebhookTest(t, "s3cret-test-secret")

	// Over the generic 64 KB limit but under 5 MB: accepted.
	var p map[string]any
	if err := json.Unmarshal(fixture(t, "pull_request.opened.json"), &p); err != nil {
		t.Fatal(err)
	}
	obj(p, "pull_request")["body"] = strings.Repeat("A long pull request description. ", 40000) // ~1.3 MB
	big, _ := json.Marshal(p)
	if len(big) < 1<<20 {
		t.Fatalf("test body only %d bytes", len(big))
	}
	resp, out := env.deliver(t, "pull_request", big, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("1 MB delivery: status %d, body %v", resp.StatusCode, out)
	}
	stored := env.messages.messages[testChannelID][0]
	if len(stored.EncryptedContent) > 4<<10 {
		t.Errorf("stored message is %d bytes; only the derived message should be stored", len(stored.EncryptedContent))
	}

	// Over 5 MB: rejected and logged.
	huge := append([]byte(`{"zen":"`), bytes.Repeat([]byte("x"), githubMaxBodySize)...)
	huge = append(huge, `"}`...)
	resp, out = env.deliver(t, "ping", huge, true)
	if resp.StatusCode != http.StatusRequestEntityTooLarge || out["code"] != "payload_too_large" {
		t.Fatalf("over 5 MB: status %d, body %v", resp.StatusCode, out)
	}
	if d := env.hooks.lastDelivery(t); d.ErrorCode != "payload_too_large" || len(d.RequestBodyPreview) > 100 {
		t.Errorf("delivery = %+v", d)
	}
}

func TestGitHubWebhookRateLimitCountsMessagesOnly(t *testing.T) {
	env := setupGitHubWebhookTest(t, "")
	push := fixture(t, "push.with-new-branch.json")
	ping := fixture(t, "ping.json")

	// Spread requests over source IPs so the per-IP limiter in front of the
	// route stays out of the way; this test is about the per-webhook budget.
	n := 0
	from := func() []string {
		n++
		return []string{"X-Forwarded-For", fmt.Sprintf("198.51.100.%d", n%250+1)}
	}

	// Ignored events never use the budget.
	for range githubRateLimitPerMinute + 10 {
		if resp, _ := env.deliver(t, "ping", ping, false, from()...); resp.StatusCode != http.StatusOK {
			t.Fatalf("ping: status %d", resp.StatusCode)
		}
	}
	for i := range githubRateLimitPerMinute {
		if resp, out := env.deliver(t, "push", push, false, from()...); resp.StatusCode != http.StatusOK {
			t.Fatalf("push %d: status %d, body %v", i, resp.StatusCode, out)
		}
	}
	resp, out := env.deliver(t, "push", push, false, from()...)
	if resp.StatusCode != http.StatusTooManyRequests || out["code"] != "rate_limited" || resp.Header.Get("Retry-After") != "60" {
		t.Fatalf("over limit: status %d, body %v", resp.StatusCode, out)
	}
	if d := env.hooks.lastDelivery(t); d.ErrorCode != "rate_limited" || d.RequestBodyPreview != "push · master · 1 commit" {
		t.Errorf("delivery = %+v", d)
	}
	if env.messageCount() != githubRateLimitPerMinute {
		t.Errorf("messages = %d, want %d", env.messageCount(), githubRateLimitPerMinute)
	}

	// The generic path keeps its own budget on the same webhook.
	r, err := http.Post(fmt.Sprintf("%s/webhooks/%s/%s", env.srv.URL, env.id, env.token),
		"application/json", strings.NewReader(`{"content":"still works"}`))
	if err != nil {
		t.Fatal(err)
	}
	r.Body.Close()
	if r.StatusCode != http.StatusOK {
		t.Errorf("generic path after GitHub limit: status %d, want 200", r.StatusCode)
	}
}

func TestValidGitHubSignature(t *testing.T) {
	// Example from GitHub's "Validating webhook deliveries" docs.
	const secret = "It's a Secret to Everybody"
	const body = "Hello, World!"
	const sig = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"
	if !validGitHubSignature(secret, []byte(body), sig) {
		t.Error("GitHub's documented example signature did not verify")
	}
	if validGitHubSignature(secret, []byte(body+" "), sig) {
		t.Error("signature verified for a different body")
	}
}

// TestGitHubWebhookUnformattedEventsSkipDecoding: events that never post are
// acknowledged without decoding, so payloads whose shape ghPayload doesn't
// fit (workflow_dispatch's "workflow" is a string) still get a 2xx.
func TestGitHubWebhookUnformattedEventsSkipDecoding(t *testing.T) {
	env := setupGitHubWebhookTest(t, "s3cret-test-secret")
	body := []byte(`{"workflow": ".github/workflows/ci.yml", "ref": "refs/heads/main", "repository": {"full_name": "o/r"}}`)
	resp, out := env.deliver(t, "workflow_dispatch", body, true)
	if resp.StatusCode != http.StatusOK || out["ignored"] != true {
		t.Errorf("status %d, body %v; want 200 ignored", resp.StatusCode, out)
	}
}

// TestGitHubWebhookDeliveryLogIsBounded: the event header and the payload's
// action reach the delivery log, so both are checked or capped.
func TestGitHubWebhookDeliveryLogIsBounded(t *testing.T) {
	env := setupGitHubWebhookTest(t, "")

	resp, out := env.deliver(t, strings.Repeat("x", 10_000), []byte("{}"), false)
	if resp.StatusCode != http.StatusBadRequest || out["code"] != "invalid_payload" {
		t.Errorf("long event header: status %d, body %v", resp.StatusCode, out)
	}

	body := []byte(`{"action": "` + strings.Repeat("a", 100_000) + `", "repository": {"full_name": "o/r"}}`)
	resp, _ = env.deliver(t, "issues", body, false)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("long action: status %d", resp.StatusCode)
	}
	if got := utf8.RuneCountInString(env.hooks.lastDelivery(t).RequestBodyPreview); got > githubMaxSummaryRunes {
		t.Errorf("summary is %d runes, want at most %d", got, githubMaxSummaryRunes)
	}
}

// A generic webhook can set an embed's icon and footer, but not a GitHub
// avatar ID or the GitHub source: those are the GitHub path's.
func TestGenericWebhookCannotClaimGitHubAvatar(t *testing.T) {
	env := setupGitHubWebhookTest(t, "")
	body := []byte(`{"embeds":[{"title":"Deploy","icon":"success","footer":"api · prod",
		"author":{"name":"octocat","github_user_id":583231}}],"source":"github"}`)
	resp, err := http.Post(fmt.Sprintf("%s/webhooks/%s/%s", env.srv.URL, env.id, env.token), "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status %d", resp.StatusCode)
	}
	var content webhookMessageContent
	if err := json.Unmarshal(env.messages.messages[testChannelID][0].EncryptedContent, &content); err != nil {
		t.Fatal(err)
	}
	e := content.Embeds[0]
	if e.Icon != "success" || e.Footer != "api · prod" {
		t.Errorf("icon %q footer %q, want them kept", e.Icon, e.Footer)
	}
	if e.Author == nil || e.Author.GitHubUserID != 0 || content.Source != "" {
		t.Errorf("generic webhook set author %+v source %q", e.Author, content.Source)
	}

	bad := []byte(`{"embeds":[{"title":"x","icon":"https://e.com/a.png"}]}`)
	resp, err = http.Post(fmt.Sprintf("%s/webhooks/%s/%s", env.srv.URL, env.id, env.token), "application/json", bytes.NewReader(bad))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("unknown icon: status %d, want 400", resp.StatusCode)
	}
}

// A GitHub webhook still called "GitHub" takes the repository's or
// organization's name from its first delivery; a name someone chose stays.
func TestGitHubWebhookNamedFromFirstDelivery(t *testing.T) {
	ping := func(t *testing.T, name, source, secret string, sign bool, body string) string {
		t.Helper()
		env := setupGitHubWebhookTest(t, secret)
		env.hooks.mu.Lock()
		env.hooks.webhooks[env.id].Name = name
		env.hooks.webhooks[env.id].Source = source
		env.hooks.mu.Unlock()
		env.deliver(t, "ping", []byte(body), sign)
		return env.hooks.name(env.id)
	}
	const repo = `{"zen":"z","hook_id":1,"repository":{"full_name":"mezalabs/meza"}}`
	const org = `{"zen":"z","hook_id":1,"organization":{"login":"mezalabs"}}`

	for _, tc := range []struct {
		desc, name, source, secret string
		sign                       bool
		body, want                 string
	}{
		{"repository ping", "GitHub", "github", "", false, repo, "mezalabs/meza"},
		{"organization ping", "GitHub", "github", "", false, org, "mezalabs"},
		{"signed ping", "GitHub", "github", "s3cret-test-secret", true, repo, "mezalabs/meza"},
		{"renamed by someone", "Deploys", "github", "", false, repo, "Deploys"},
		{"generic webhook", "GitHub", "generic", "", false, repo, "GitHub"},
		{"bad signature", "GitHub", "github", "s3cret-test-secret", false, repo, "GitHub"},
		{"no repository or org", "GitHub", "github", "", false, `{"zen":"z"}`, "GitHub"},
	} {
		t.Run(tc.desc, func(t *testing.T) {
			if got := ping(t, tc.name, tc.source, tc.secret, tc.sign, tc.body); got != tc.want {
				t.Errorf("name = %q, want %q", got, tc.want)
			}
		})
	}
}
