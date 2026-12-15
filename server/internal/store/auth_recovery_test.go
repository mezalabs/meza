package store

import (
	"context"
	"sort"
	"testing"
	"time"

	"github.com/mezalabs/meza/internal/models"
)

// Recovery ends every other session and reports their devices, so the caller
// can block their access and media tokens, which outlive the refresh tokens.
func TestRecoverAccountReportsEndedDevices(t *testing.T) {
	pool := newTestPool(t)
	ctx := context.Background()
	f := &fixture{pool: pool}
	userID := f.addUser(t, "rec")
	var email string
	if err := pool.QueryRow(ctx, `SELECT email FROM users WHERE id = $1`, userID).Scan(&email); err != nil {
		t.Fatal(err)
	}
	f.exec(t, `INSERT INTO user_auth (user_id, auth_key_hash, salt, encrypted_key_bundle, key_bundle_iv)
	           VALUES ($1, 'h', '\x00', '\x00', '\x00')`, userID)

	s := NewAuthStore(pool)
	exp := time.Now().Add(time.Hour)
	for i, dev := range []string{"dev-a", "dev-b", "dev-b", "dev-keep"} {
		if err := s.StoreRefreshToken(ctx, "hash-"+string(rune('0'+i)), userID, dev, exp); err != nil {
			t.Fatal(err)
		}
	}

	bundle := models.EncryptedBundle{EncryptedKeyBundle: []byte{1}, KeyBundleIV: []byte{2}}
	gotUser, ended, err := s.RecoverAccount(ctx, email, "new", []byte{3}, bundle,
		func([]byte) bool { return true }, "dev-keep")
	if err != nil {
		t.Fatalf("RecoverAccount: %v", err)
	}
	if gotUser != userID {
		t.Errorf("user = %q, want %q", gotUser, userID)
	}
	sort.Strings(ended)
	if len(ended) != 2 || ended[0] != "dev-a" || ended[1] != "dev-b" {
		t.Errorf("ended devices = %v, want [dev-a dev-b]", ended)
	}
	var left int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM refresh_tokens WHERE user_id = $1`, userID).Scan(&left); err != nil {
		t.Fatal(err)
	}
	if left != 1 {
		t.Errorf("refresh tokens left = %d, want 1 (dev-keep)", left)
	}

	// Without exclusions every session ends.
	_, ended, err = s.RecoverAccount(ctx, email, "newer", []byte{4}, bundle,
		func([]byte) bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	if len(ended) != 1 || ended[0] != "dev-keep" {
		t.Errorf("ended devices = %v, want [dev-keep]", ended)
	}
}
