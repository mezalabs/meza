package federation

import (
	"context"
	"errors"
	"testing"
)

func TestGetKeyTellsOutageFromUnknownKey(t *testing.T) {
	pub, _ := generateTestKey(t)
	server := serveJWKS(t, pub, "known")
	client := newTestClient()
	ctx := context.Background()

	if _, err := client.GetKey(ctx, server.URL, "unknown"); err == nil || errors.Is(err, ErrKeysUnavailable) {
		t.Errorf("unknown key: %v, want an error that isn't ErrKeysUnavailable", err)
	}
	server.Close()
	if _, err := client.GetKey(ctx, server.URL, "unknown"); !errors.Is(err, ErrKeysUnavailable) {
		t.Errorf("home server down: %v, want ErrKeysUnavailable", err)
	}
}
