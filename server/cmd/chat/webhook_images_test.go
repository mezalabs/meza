package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/imageproxy"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/subjects"
)

// postGeneric sends a JSON body to the env's generic webhook URL.
func (e *githubTestEnv) postGeneric(t *testing.T, body string) {
	t.Helper()
	resp, err := http.Post(fmt.Sprintf("%s/webhooks/%s/%s", e.srv.URL, e.id, e.token), "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status %d, want 200", resp.StatusCode)
	}
}

const tracker = "tracker.example"

const externalImagesBody = `{"content":"hi","avatar_url":"https://` + tracker + `/a.png?r=1",
	"embeds":[{"title":"t","author":{"name":"A","icon_url":"https://` + tracker + `/i.png"}}]}`

func testImageSigner(t *testing.T) *imageproxy.Signer {
	t.Helper()
	s, err := imageproxy.NewSigner("0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func decodeContent(t *testing.T, raw []byte) webhookMessageContent {
	t.Helper()
	var c webhookMessageContent
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	return c
}

// wantSigned checks that readers get signed paths for both of the body's
// images, and nothing that names the sender's host.
func wantSigned(t *testing.T, s *imageproxy.Signer, raw []byte) {
	t.Helper()
	if strings.Contains(string(raw), tracker) {
		t.Errorf("content names the sender's host: %s", raw)
	}
	c := decodeContent(t, raw)
	if u, ok := s.Verify(c.AvatarURL); !ok || u != "https://"+tracker+"/a.png?r=1" {
		t.Errorf("avatar_url %q stands for %q, %v", c.AvatarURL, u, ok)
	}
	if u, ok := s.Verify(c.Embeds[0].Author.IconURL); !ok || u != "https://"+tracker+"/i.png" {
		t.Errorf("icon_url %q stands for %q, %v", c.Embeds[0].Author.IconURL, u, ok)
	}
}

// Readers must never be handed a sender's image URL: loading it tells the
// sender's host who reads the channel, and when.
func TestGenericWebhookImagesNeverReachReaders(t *testing.T) {
	for _, signer := range []*imageproxy.Signer{testImageSigner(t), nil} {
		e := setupGitHubWebhookTest(t, "")
		e.svc.imageSigner = signer
		sub, err := e.svc.nc.SubscribeSync(subjects.DeliverChannel(testChannelID))
		if err != nil {
			t.Fatal(err)
		}
		e.postGeneric(t, externalImagesBody)

		raw, err := sub.NextMsg(2 * time.Second)
		if err != nil {
			t.Fatal(err)
		}
		var event v1.Event
		if err := proto.Unmarshal(raw.Data, &event); err != nil {
			t.Fatal(err)
		}
		delivered := event.GetMessageCreate().EncryptedContent
		if signer != nil {
			wantSigned(t, signer, delivered)
			wantSigned(t, signer, e.messages.messages[testChannelID][0].EncryptedContent)
			continue
		}
		// No secret: the message arrives without its images.
		c := decodeContent(t, delivered)
		if c.Content != "hi" || c.AvatarURL != "" || c.Embeds[0].Author.Name != "A" || c.Embeds[0].Author.IconURL != "" {
			t.Errorf("without a secret, delivered %s", delivered)
		}
	}
}

// Messages stored before URLs were signed are signed when they are read.
func TestStoredRawWebhookImagesAreSignedOnRead(t *testing.T) {
	signer := testImageSigner(t)
	svc := &chatService{imageSigner: signer}
	stored := []byte(`{"webhook_id":"w","webhook_name":"CI","content":"<b>","avatar_url":"https://` + tracker + `/a.png?r=1",` +
		`"embeds":[{"title":"t","color":0,"author":{"name":"A","icon_url":"https://` + tracker + `/i.png"},"fields":[{"name":"n","value":"v"}]}]}`)
	got := svc.messageToProto(&models.Message{Type: 6, EncryptedContent: stored}, nil).EncryptedContent
	wantSigned(t, signer, got)
	c := decodeContent(t, got)
	if c.Content != "<b>" || c.Embeds[0].Color == nil || len(c.Embeds[0].Fields) != 1 {
		t.Errorf("lost part of the message: %s", got)
	}

	// Already signed, or on Meza's media service: untouched.
	if again := svc.webhookContentForReaders(got); string(again) != string(got) {
		t.Errorf("signed content changed: %s", again)
	}
	own := `{"webhook_id":"w","avatar_url":"/media/01M9SFKA4QEKTG3N2JNBC58VM3"}`
	if g := svc.webhookContentForReaders([]byte(own)); string(g) != own {
		t.Errorf("uploaded avatar changed: %s", g)
	}

	// Only webhook messages are touched; anything else is ciphertext.
	if g := svc.messageToProto(&models.Message{EncryptedContent: stored}, nil).EncryptedContent; string(g) != string(stored) {
		t.Errorf("a user's message changed: %s", g)
	}
}

func TestReaderImageURL(t *testing.T) {
	svc := &chatService{imageSigner: testImageSigner(t)}
	for _, raw := range []string{"", "http://" + tracker + "/a.png", "//" + tracker + "/a.png", "/media/../x", "data:image/png,x"} {
		if got := svc.readerImageURL(raw); got != "" {
			t.Errorf("readerImageURL(%q) = %q, want none", raw, got)
		}
	}
	if got := svc.readerImageURL("HTTPS://" + tracker + "/a.png"); !strings.HasPrefix(got, imageproxy.PathPrefix) {
		t.Errorf("upper-case scheme: %q", got)
	}
	// Settings show a webhook's own avatar to its managers the same way.
	if got := svc.webhookToProto(&models.Webhook{AvatarURL: "https://" + tracker + "/a.png"}).AvatarUrl; !strings.HasPrefix(got, imageproxy.PathPrefix) {
		t.Errorf("webhook avatar: %q", got)
	}
}
