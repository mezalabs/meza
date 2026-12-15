package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sort"
	"testing"
	"time"

	"connectrpc.com/connect"
	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

type fakeBlocker struct {
	fail  bool
	calls []blockCall
}

type blockCall struct {
	device string
	ttl    time.Duration
}

func (b *fakeBlocker) BlockDevice(_ context.Context, deviceID string, ttl time.Duration) error {
	b.calls = append(b.calls, blockCall{deviceID, ttl})
	if b.fail {
		return errors.New("redis unavailable")
	}
	return nil
}

// fakeRetryStore mirrors DeviceBlockRetryStore's semantics in memory.
type fakeRetryStore struct {
	rows map[string]store.PendingDeviceBlock
}

func newFakeRetryStore() *fakeRetryStore {
	return &fakeRetryStore{rows: map[string]store.PendingDeviceBlock{}}
}

func (f *fakeRetryStore) EnqueueDeviceBlock(_ context.Context, id string, until, next time.Time) error {
	p, ok := f.rows[id]
	if !ok {
		f.rows[id] = store.PendingDeviceBlock{DeviceID: id, Until: until, NextAttemptAt: next}
		return nil
	}
	if until.After(p.Until) {
		p.Until = until
	}
	if next.Before(p.NextAttemptAt) {
		p.NextAttemptAt = next
	}
	f.rows[id] = p
	return nil
}

func (f *fakeRetryStore) DueDeviceBlocks(_ context.Context, now time.Time, limit int) ([]store.PendingDeviceBlock, error) {
	var out []store.PendingDeviceBlock
	for _, p := range f.rows {
		if !p.NextAttemptAt.After(now) {
			out = append(out, p)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].NextAttemptAt.Before(out[j].NextAttemptAt) })
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (f *fakeRetryStore) RescheduleDeviceBlock(_ context.Context, id string, attempts int, next time.Time) error {
	p := f.rows[id]
	p.Attempts = attempts
	p.NextAttemptAt = next
	f.rows[id] = p
	return nil
}

func (f *fakeRetryStore) DeleteDeviceBlock(_ context.Context, id string) error {
	delete(f.rows, id)
	return nil
}

type clock struct{ t time.Time }

func (c *clock) now() time.Time          { return c.t }
func (c *clock) advance(d time.Duration) { c.t = c.t.Add(d) }
func newClock() *clock                   { return &clock{t: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)} }
func newTestRetrier(b *fakeBlocker, s *fakeRetryStore, c *clock) *deviceBlockRetrier {
	r := newDeviceBlockRetrier(b, s)
	r.now = c.now
	return r
}

func TestDeviceBlockBackoff(t *testing.T) {
	want := []time.Duration{
		5 * time.Second, 10 * time.Second, 20 * time.Second, 40 * time.Second,
		80 * time.Second, 160 * time.Second, 5 * time.Minute, 5 * time.Minute,
	}
	for i, w := range want {
		if got := deviceBlockBackoff(i + 1); got != w {
			t.Errorf("deviceBlockBackoff(%d) = %v, want %v", i+1, got, w)
		}
	}
	if got := deviceBlockBackoff(1000); got != deviceBlockRetryMaxBackoff {
		t.Errorf("deviceBlockBackoff(1000) = %v, want the cap", got)
	}
}

func TestBlockSucceedsWithoutPersisting(t *testing.T) {
	b, s, c := &fakeBlocker{}, newFakeRetryStore(), newClock()
	newTestRetrier(b, s, c).Block(context.Background(), "dev1")
	if len(b.calls) != 1 || b.calls[0].ttl != auth.RevocationTTL {
		t.Fatalf("calls = %+v, want one block for RevocationTTL", b.calls)
	}
	if len(s.rows) != 0 {
		t.Fatalf("persisted %d retries after a successful block", len(s.rows))
	}
}

func TestBlockFailurePersistsRetry(t *testing.T) {
	b, s, c := &fakeBlocker{fail: true}, newFakeRetryStore(), newClock()
	newTestRetrier(b, s, c).Block(context.Background(), "dev1")
	p, ok := s.rows["dev1"]
	if !ok {
		t.Fatal("failed block was not persisted")
	}
	if !p.Until.Equal(c.t.Add(auth.RevocationTTL)) {
		t.Errorf("until = %v, want now + RevocationTTL", p.Until)
	}
	if !p.NextAttemptAt.Equal(c.t.Add(deviceBlockRetryBaseBackoff)) {
		t.Errorf("next attempt = %v, want now + base backoff", p.NextAttemptAt)
	}
}

func TestRunOnceRetriesWithBackoffThenDropsOnSuccess(t *testing.T) {
	ctx := context.Background()
	b, s, c := &fakeBlocker{fail: true}, newFakeRetryStore(), newClock()
	r := newTestRetrier(b, s, c)
	start := c.t
	r.Block(ctx, "dev1")

	// Not due yet: nothing is tried.
	c.advance(deviceBlockRetryBaseBackoff - time.Second)
	if n, err := r.RunOnce(ctx); err != nil || n != 0 || len(b.calls) != 1 {
		t.Fatalf("before due: settled=%d err=%v calls=%d", n, err, len(b.calls))
	}

	// Due: it fails again, and the wait doubles.
	c.advance(time.Second)
	if n, err := r.RunOnce(ctx); err != nil || n != 0 {
		t.Fatalf("first retry: settled=%d err=%v", n, err)
	}
	p := s.rows["dev1"]
	if p.Attempts != 1 || !p.NextAttemptAt.Equal(c.t.Add(10*time.Second)) {
		t.Fatalf("after first retry: %+v", p)
	}

	// Redis is back: the retry blocks for what is left of the window, then
	// drops the row.
	b.fail = false
	c.advance(10 * time.Second)
	if n, err := r.RunOnce(ctx); err != nil || n != 1 {
		t.Fatalf("second retry: settled=%d err=%v", n, err)
	}
	last := b.calls[len(b.calls)-1]
	if want := start.Add(auth.RevocationTTL).Sub(c.t); last.device != "dev1" || last.ttl != want {
		t.Errorf("block = %+v, want dev1 for %v", last, want)
	}
	if len(s.rows) != 0 {
		t.Fatalf("row kept after a successful retry: %+v", s.rows)
	}
}

func TestRunOnceDropsExpiredWithoutBlocking(t *testing.T) {
	ctx := context.Background()
	b, s, c := &fakeBlocker{fail: true}, newFakeRetryStore(), newClock()
	r := newTestRetrier(b, s, c)
	r.Block(ctx, "dev1")
	calls := len(b.calls)

	c.advance(auth.RevocationTTL)
	if n, err := r.RunOnce(ctx); err != nil || n != 1 {
		t.Fatalf("settled=%d err=%v", n, err)
	}
	if len(b.calls) != calls {
		t.Errorf("tried to block a device whose tokens have expired")
	}
	if len(s.rows) != 0 {
		t.Fatalf("expired row kept: %+v", s.rows)
	}
}

func TestRunOnceSurvivesARestart(t *testing.T) {
	ctx := context.Background()
	s, c := newFakeRetryStore(), newClock()
	newTestRetrier(&fakeBlocker{fail: true}, s, c).Block(ctx, "dev1")

	// A new retrier over the same store (a restarted auth service) picks the
	// pending block up.
	b := &fakeBlocker{}
	c.advance(deviceBlockRetryBaseBackoff)
	if n, err := newTestRetrier(b, s, c).RunOnce(ctx); err != nil || n != 1 {
		t.Fatalf("settled=%d err=%v", n, err)
	}
	if len(b.calls) != 1 || b.calls[0].device != "dev1" {
		t.Fatalf("calls = %+v", b.calls)
	}
}

func TestBlockWithoutStoreOnlyLogs(t *testing.T) {
	r := newDeviceBlockRetrier(&fakeBlocker{fail: true}, nil)
	r.Block(context.Background(), "dev1") // must not panic
}

// Logout succeeds for the user when the device can't be blocked, and the
// block is left for the background retry.
func TestLogoutSucceedsAndPersistsRetryWhenBlockFails(t *testing.T) {
	svc := newAuthService(newMockAuthStore(), newMockDeviceStore(), testutil.TestHMACSecret, testutil.TestEd25519Keys)
	s, c := newFakeRetryStore(), newClock()
	svc.blockRetrier = newTestRetrier(&fakeBlocker{fail: true}, s, c)

	mux := http.NewServeMux()
	path, handler := mezav1connect.NewAuthServiceHandler(svc,
		connect.WithInterceptors(auth.NewOptionalConnectInterceptor(testutil.TestEd25519Keys.PublicKey)),
	)
	mux.Handle(path, handler)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	client := mezav1connect.NewAuthServiceClient(http.DefaultClient, server.URL)

	access, _, err := auth.GenerateTokenPairEd25519("user1", "dev1", testutil.TestEd25519Keys, "", false)
	if err != nil {
		t.Fatal(err)
	}
	req := connect.NewRequest(&v1.LogoutRequest{})
	req.Header().Set("Authorization", "Bearer "+access)
	if _, err := client.Logout(context.Background(), req); err != nil {
		t.Fatalf("Logout failed when the block failed: %v", err)
	}
	if _, ok := s.rows["dev1"]; !ok {
		t.Fatal("the failed block was not persisted for retry")
	}
}
