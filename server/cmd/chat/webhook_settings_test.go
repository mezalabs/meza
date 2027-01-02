package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"connectrpc.com/connect"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// The settings RPCs need a few more store methods than the execute paths.

func (m *mockWebhookStore) GetWebhook(ctx context.Context, id string) (*models.Webhook, error) {
	w, err := m.GetWebhookWithToken(ctx, id)
	if err != nil {
		return nil, err
	}
	w.HasSigningSecret = w.SigningSecret != ""
	w.SigningSecret, w.TokenHash = "", nil
	return w, nil
}

func (m *mockWebhookStore) CreateWebhook(_ context.Context, w *models.Webhook) error {
	m.add(w)
	return nil
}

func (m *mockWebhookStore) CountByChannel(context.Context, string) (int, error) { return 0, nil }
func (m *mockWebhookStore) CountByServer(context.Context, string) (int, error)  { return 0, nil }

func (m *mockWebhookStore) ListByChannel(_ context.Context, channelID string) ([]*models.Webhook, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []*models.Webhook
	for _, w := range m.webhooks {
		if w.ChannelID == channelID {
			cp := *w
			out = append(out, &cp)
		}
	}
	return out, nil
}

func (m *mockWebhookStore) RecentDeliveries(_ context.Context, ids []string, n int) (map[string][]*models.WebhookDelivery, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := map[string][]*models.WebhookDelivery{}
	for _, id := range ids {
		for i := len(m.deliveries) - 1; i >= 0 && len(out[id]) < n; i-- {
			if m.deliveries[i].WebhookID == id {
				out[id] = append(out[id], m.deliveries[i])
			}
		}
	}
	return out, nil
}

func TestWebhookCORS(t *testing.T) {
	env := setupGitHubWebhookTest(t, "")
	generic := fmt.Sprintf("%s/webhooks/%s/%s", env.srv.URL, env.id, env.token)

	for _, url := range []string{generic, env.githubURL()} {
		req, _ := http.NewRequest(http.MethodOptions, url, nil)
		req.Header.Set("Origin", "https://app.meza.chat")
		req.Header.Set("Access-Control-Request-Method", "POST")
		req.Header.Set("Access-Control-Request-Headers", "content-type")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusNoContent {
			t.Errorf("%s preflight: status %d, want 204", url, resp.StatusCode)
		}
		h := resp.Header
		if h.Get("Access-Control-Allow-Origin") != "*" ||
			!strings.Contains(h.Get("Access-Control-Allow-Methods"), "POST") ||
			!strings.EqualFold(h.Get("Access-Control-Allow-Headers"), "Content-Type") {
			t.Errorf("%s preflight headers = %v", url, h)
		}
		if h.Get("Access-Control-Allow-Credentials") != "" {
			t.Errorf("%s: credentials must not be allowed", url)
		}
	}

	req, _ := http.NewRequest(http.MethodPost, generic, strings.NewReader(`{"content":"hi"}`))
	req.Header.Set("Origin", "https://app.meza.chat")
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Access-Control-Allow-Origin") != "*" {
		t.Errorf("POST: status %d, ACAO %q", resp.StatusCode, resp.Header.Get("Access-Control-Allow-Origin"))
	}

	// Errors carry the header too, so a browser can read why it failed.
	resp, err = http.Post(generic+"x", "application/json", strings.NewReader(`{"content":"hi"}`))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized || resp.Header.Get("Access-Control-Allow-Origin") != "*" {
		t.Errorf("wrong token: status %d, ACAO %q", resp.StatusCode, resp.Header.Get("Access-Control-Allow-Origin"))
	}
}

func TestWebhookWrongTokenIsLoggedAndCapped(t *testing.T) {
	env := setupGitHubWebhookTest(t, "")
	urls := []string{
		fmt.Sprintf("%s/webhooks/%s/not-the-token", env.srv.URL, env.id),
		fmt.Sprintf("%s/webhooks/%s/not-the-token/github", env.srv.URL, env.id),
	}
	for i := range webhookBadTokenLogPerMinute + 5 {
		resp, err := http.Post(urls[i%2], "application/json", strings.NewReader(`{"content":"hi"}`))
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("status %d, want 401", resp.StatusCode)
		}
	}

	d := env.hooks.lastDelivery(t)
	if d.Success || d.ErrorCode != "invalid_token" || d.RequestBodyPreview != "" {
		t.Errorf("delivery = %+v, want failed invalid_token without a body preview", d)
	}
	env.hooks.mu.Lock()
	n := len(env.hooks.deliveries)
	env.hooks.mu.Unlock()
	if n != webhookBadTokenLogPerMinute {
		t.Errorf("logged %d wrong-token deliveries, want the cap of %d", n, webhookBadTokenLogPerMinute)
	}

	// An unknown webhook ID is not logged anywhere.
	resp, err := http.Post(fmt.Sprintf("%s/webhooks/%s/tok", env.srv.URL, models.NewID()), "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Errorf("unknown webhook: status %d, want 404", resp.StatusCode)
	}
}

func TestDeliveryOutcome(t *testing.T) {
	for _, tc := range []struct {
		name string
		d    models.WebhookDelivery
		want v1.WebhookDeliveryOutcome
	}{
		{"posted", models.WebhookDelivery{Success: true, MessageID: "m", RequestBodyPreview: `{"content":"x"}`}, v1.WebhookDeliveryOutcome_WEBHOOK_DELIVERY_OUTCOME_POSTED},
		{"ignored", models.WebhookDelivery{Success: true, RequestBodyPreview: "check_run · ignored"}, v1.WebhookDeliveryOutcome_WEBHOOK_DELIVERY_OUTCOME_IGNORED},
		{"failed", models.WebhookDelivery{ErrorCode: "invalid_signature"}, v1.WebhookDeliveryOutcome_WEBHOOK_DELIVERY_OUTCOME_FAILED},
		{"ping", models.WebhookDelivery{Success: true, RequestBodyPreview: "ping · ok · o/r"}, v1.WebhookDeliveryOutcome_WEBHOOK_DELIVERY_OUTCOME_TEST},
		{"test", models.WebhookDelivery{Success: true, MessageID: "m", RequestBodyPreview: webhookTestSummary}, v1.WebhookDeliveryOutcome_WEBHOOK_DELIVERY_OUTCOME_TEST},
	} {
		if got := deliveryOutcome(&tc.d); got != tc.want {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestValidateWebhookAvatarURL(t *testing.T) {
	for url, ok := range map[string]bool{
		"":                                  true,
		"https://example.com/a.png":         true,
		"/media/01M9HNDT0RGSS84BYF9Q1ZRJHG": true,
		"http://example.com/a.png":          false,
		"/media/../etc/passwd":              false,
		"/media/abc/thumb":                  false,
		"//evil.example/a.png":              false,
	} {
		if err := validateWebhookAvatarURL(url); (err == nil) != ok {
			t.Errorf("validateWebhookAvatarURL(%q) = %v, want ok=%v", url, err, ok)
		}
	}
}

// setupWebhookRPCTest serves the chat service over Connect with an owner who
// manages one webhook on the server's general channel.
func setupWebhookRPCTest(t *testing.T) (client mezav1connect.ChatServiceClient, hooks *mockWebhookStore, messages *mockMessageStore, ownerID, channelID, webhookID string) {
	t.Helper()
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { rdb.Close() })

	roleStore := newMockRoleStore()
	chatStore := newMockChatStore(roleStore)
	messages = newMockMessageStore()
	hooks = &mockWebhookStore{webhooks: map[string]*models.Webhook{}}

	svc := newTestChatService(chatServiceConfig{
		ChatStore:               chatStore,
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

	ownerID = models.NewID()
	srv, err := chatStore.CreateServer(context.Background(), "Test", ownerID, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, ch := range chatStore.channels {
		if ch.ServerID == srv.ID {
			channelID = ch.ID
		}
	}
	webhookID = models.NewID()
	_, hash, _ := store.GenerateWebhookToken()
	hooks.add(&models.Webhook{ID: webhookID, ChannelID: channelID, ServerID: srv.ID, Name: "CI", TokenHash: hash, Source: models.WebhookSourceGeneric})

	interceptor := connect.WithInterceptors(auth.NewConnectInterceptor(testutil.TestEd25519Keys.PublicKey))
	mux := http.NewServeMux()
	path, handler := mezav1connect.NewChatServiceHandler(svc, interceptor)
	mux.Handle(path, handler)
	hs := httptest.NewServer(mux)
	t.Cleanup(hs.Close)
	return mezav1connect.NewChatServiceClient(http.DefaultClient, hs.URL), hooks, messages, ownerID, channelID, webhookID
}

func TestSendTestWebhookMessage(t *testing.T) {
	client, hooks, messages, ownerID, channelID, webhookID := setupWebhookRPCTest(t)
	ctx := context.Background()

	resp, err := client.SendTestWebhookMessage(ctx, testutil.AuthedRequest(t, ownerID, &v1.SendTestWebhookMessageRequest{WebhookId: webhookID}))
	if err != nil {
		t.Fatal(err)
	}
	d := resp.Msg.Delivery
	if d.Outcome != v1.WebhookDeliveryOutcome_WEBHOOK_DELIVERY_OUTCOME_TEST || d.MessageId == "" {
		t.Errorf("delivery = %+v, want a test with a message", d)
	}
	if n := len(messages.messages); n != 1 {
		t.Errorf("messages = %d, want 1", n)
	}
	if got := hooks.lastDelivery(t); got.RequestBodyPreview != webhookTestSummary {
		t.Errorf("logged %q, want %q", got.RequestBodyPreview, webhookTestSummary)
	}

	// The list carries it as the newest recent delivery.
	list, err := client.ListChannelWebhooks(ctx, testutil.AuthedRequest(t, ownerID, &v1.ListChannelWebhooksRequest{ChannelId: channelID}))
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Msg.Webhooks) != 1 || len(list.Msg.Webhooks[0].RecentDeliveries) != 1 ||
		list.Msg.Webhooks[0].RecentDeliveries[0].Outcome != v1.WebhookDeliveryOutcome_WEBHOOK_DELIVERY_OUTCOME_TEST ||
		list.Msg.Webhooks[0].Source != models.WebhookSourceGeneric {
		t.Errorf("list = %+v", list.Msg.Webhooks)
	}

	// Someone who can't manage the webhook can't send one.
	stranger := models.NewID()
	_, err = client.SendTestWebhookMessage(ctx, testutil.AuthedRequest(t, stranger, &v1.SendTestWebhookMessageRequest{WebhookId: webhookID}))
	if err == nil {
		t.Fatal("stranger sent a test message")
	}
}

func TestCreateWebhookSource(t *testing.T) {
	client, _, _, ownerID, channelID, _ := setupWebhookRPCTest(t)
	ctx := context.Background()

	for source, want := range map[string]string{"": "generic", "github": "github", "generic": "generic"} {
		resp, err := client.CreateWebhook(ctx, testutil.AuthedRequest(t, ownerID, &v1.CreateWebhookRequest{
			ChannelId: channelID, Name: "Hook", Source: source,
		}))
		if err != nil {
			t.Fatalf("source %q: %v", source, err)
		}
		if resp.Msg.Webhook.Source != want {
			t.Errorf("source %q: got %q, want %q", source, resp.Msg.Webhook.Source, want)
		}
		// Secrets are opt-in from the webhook's settings.
		if resp.Msg.Secret != "" || resp.Msg.Webhook.HasSigningSecret {
			t.Errorf("source %q: created with a signing secret", source)
		}
	}
	_, err := client.CreateWebhook(ctx, testutil.AuthedRequest(t, ownerID, &v1.CreateWebhookRequest{
		ChannelId: channelID, Name: "Hook", Source: "gitlab",
	}))
	if connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Errorf("unknown source: %v, want InvalidArgument", err)
	}
}

// A webhook with a signing secret refuses the generic path, which can't check
// a signature; one without keeps taking plain JSON there.
func TestGenericPathRequiresNoSecret(t *testing.T) {
	post := func(env *githubTestEnv) (*http.Response, map[string]any) {
		t.Helper()
		resp, err := http.Post(fmt.Sprintf("%s/webhooks/%s/%s", env.srv.URL, env.id, env.token),
			"application/json", strings.NewReader(`{"content":"hi"}`))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp, out
	}

	signed := setupGitHubWebhookTest(t, "s3cret-test-secret")
	resp, out := post(signed)
	if resp.StatusCode != http.StatusUnauthorized || out["code"] != "signature_required" {
		t.Fatalf("with a secret: status %d, body %v; want 401 signature_required", resp.StatusCode, out)
	}
	if signed.messageCount() != 0 {
		t.Errorf("with a secret: %d messages posted, want 0", signed.messageCount())
	}
	d := signed.hooks.lastDelivery(t)
	if d.Success || d.ErrorCode != "signature_required" || d.RequestBodyPreview != "" {
		t.Errorf("delivery = %+v, want failed signature_required without a body preview", d)
	}

	unsigned := setupGitHubWebhookTest(t, "")
	if resp, out := post(unsigned); resp.StatusCode != http.StatusOK || unsigned.messageCount() != 1 {
		t.Fatalf("without a secret: status %d, body %v, messages %d", resp.StatusCode, out, unsigned.messageCount())
	}
}
