package s3

import (
	"context"
	"fmt"
	"net/url"
	"testing"
	"time"
)

func newTestClient(t *testing.T) (*Client, *time.Time) {
	t.Helper()
	// Region is set, so presigning needs no network.
	c, err := NewClient("http://localhost:9", "ak", "sk", "bucket", "us-east-1", false)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	c.now = func() time.Time { return now }
	return c, &now
}

func TestPresignedGETReusesURLForHalfItsLifetime(t *testing.T) {
	c, now := newTestClient(t)
	ctx := context.Background()

	first, valid1, err := c.PresignedGET(ctx, "uploads/a", "a.png", time.Hour, true)
	if err != nil {
		t.Fatal(err)
	}
	if want := now.Add(time.Hour); !valid1.Equal(want) {
		t.Fatalf("validUntil = %v, want %v", valid1, want)
	}

	*now = now.Add(29 * time.Minute)
	again, valid2, err := c.PresignedGET(ctx, "uploads/a", "a.png", time.Hour, true)
	if err != nil {
		t.Fatal(err)
	}
	if again != first || !valid2.Equal(valid1) {
		t.Fatalf("expected the URL to be reused within half its lifetime")
	}

	*now = now.Add(2 * time.Minute) // 31 minutes after issue
	_, valid3, err := c.PresignedGET(ctx, "uploads/a", "a.png", time.Hour, true)
	if err != nil {
		t.Fatal(err)
	}
	if !valid3.Equal(now.Add(time.Hour)) {
		t.Fatalf("expected a new URL after half its lifetime, validUntil = %v", valid3)
	}
}

func TestPresignedGETKeysOnEverythingInTheURL(t *testing.T) {
	c, _ := newTestClient(t)
	ctx := context.Background()
	base, _, _ := c.PresignedGET(ctx, "uploads/a", "a.png", time.Hour, true)
	for name, args := range map[string]struct {
		key, file string
		inline    bool
	}{
		"object":      {"uploads/b", "a.png", true},
		"filename":    {"uploads/a", "b.png", true},
		"disposition": {"uploads/a", "a.png", false},
	} {
		u, _, err := c.PresignedGET(ctx, args.key, args.file, time.Hour, args.inline)
		if err != nil {
			t.Fatal(err)
		}
		if u == base {
			t.Errorf("%s: a different %s returned the cached URL", name, name)
		}
	}
}

func TestPresignedGETAsksForPrivateCaching(t *testing.T) {
	c, _ := newTestClient(t)
	raw, err := c.GeneratePresignedGET(context.Background(), "uploads/a", "a.png", time.Hour, true)
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	if got := u.Query().Get("response-cache-control"); got != "private, max-age=3600" {
		t.Fatalf("response-cache-control = %q", got)
	}
}

func TestPresignCacheStaysBounded(t *testing.T) {
	c, _ := newTestClient(t)
	ctx := context.Background()
	for i := range presignCacheMax + 10 {
		if _, _, err := c.PresignedGET(ctx, fmt.Sprintf("uploads/%d", i), "f", time.Hour, true); err != nil {
			t.Fatal(err)
		}
	}
	if n := len(c.presigned); n > presignCacheMax {
		t.Fatalf("cache holds %d entries, max %d", n, presignCacheMax)
	}
}
