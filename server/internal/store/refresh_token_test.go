package store

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

func TestRotateRefreshToken(t *testing.T) {
	pool := newTestPool(t)
	ctx := context.Background()
	f := &fixture{pool: pool}
	userID := f.addUser(t, "rot")
	s := NewAuthStore(pool)
	exp := time.Now().Add(time.Hour)
	for _, h := range []string{"a", "taken", "raced"} {
		if err := s.StoreRefreshToken(ctx, h, userID, "dev", exp); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.StoreRefreshToken(ctx, "expired", userID, "dev", time.Now().Add(-time.Minute)); err != nil {
		t.Fatal(err)
	}

	// The insert fails (the new hash exists): the old token must survive.
	if err := s.RotateRefreshToken(ctx, "a", "taken", exp); err == nil || errors.Is(err, ErrNotFound) {
		t.Fatalf("failed insert: %v, want an error that isn't ErrNotFound", err)
	}
	if err := s.RotateRefreshToken(ctx, "a", "b", exp); err != nil {
		t.Fatalf("old token after a failed insert: %v", err)
	}
	var user, device string
	if err := pool.QueryRow(ctx, `SELECT user_id, device_id FROM refresh_tokens WHERE token_hash = 'b'`).Scan(&user, &device); err != nil {
		t.Fatal(err)
	}
	if user != userID || device != "dev" {
		t.Errorf("new token belongs to %s/%s, want %s/dev", user, device, userID)
	}
	for _, h := range []string{"a", "expired", "unknown"} {
		if err := s.RotateRefreshToken(ctx, h, "c", exp); !errors.Is(err, ErrNotFound) {
			t.Errorf("rotate %q: %v, want ErrNotFound", h, err)
		}
	}

	// Single use holds under concurrency.
	var wg sync.WaitGroup
	errs := make([]error, 8)
	for i := range errs {
		wg.Go(func() { errs[i] = s.RotateRefreshToken(ctx, "raced", "raced-"+string(rune('0'+i)), exp) })
	}
	wg.Wait()
	won := 0
	for _, err := range errs {
		if err == nil {
			won++
		} else if !errors.Is(err, ErrNotFound) {
			t.Errorf("concurrent rotation: %v", err)
		}
	}
	if won != 1 {
		t.Errorf("%d concurrent rotations succeeded, want 1", won)
	}

	pool.Close()
	if err := s.RotateRefreshToken(ctx, "b", "c", exp); err == nil || errors.Is(err, ErrNotFound) {
		t.Errorf("database gone: %v, want an error that isn't ErrNotFound", err)
	}
}
