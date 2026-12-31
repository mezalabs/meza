package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"strings"
	"testing"

	"connectrpc.com/connect"
	"github.com/redis/go-redis/v9"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
)

// The per-email recovery rate limit lives in Redis. Without Redis it can't be
// enforced, so RecoverAccount must refuse (Unavailable) rather than let an
// attacker guess recovery proofs without a limit. Replaces the MANUAL check
// in server/security/auth_test.go.
//
// The Redis is this test's own (miniredis, as in TestOpenSessionSurvivesOutage):
// stopping it can't touch another test or a shared stack. Postgres is real.
func TestAccountRecoveryFailsClosedWithoutRedis(t *testing.T) {
	o := newOutage(t)
	ctx := context.Background()
	rdb := redis.NewClient(&redis.Options{Addr: o.redis.Addr()})
	t.Cleanup(func() { rdb.Close() })
	o.svc.redisClient = rdb // as main.go wires it

	verifier := bytes.Repeat([]byte{7}, 32)
	newAccount := func() (email string) {
		t.Helper()
		id := models.NewID()
		email = strings.ToLower(id) + "@example.test"
		hash := sha256.Sum256(verifier)
		if _, err := o.pool.Exec(ctx, `INSERT INTO users (id, email, username) VALUES ($1, $2, $3)`,
			id, email, "r"+strings.ToLower(id)); err != nil {
			t.Fatal(err)
		}
		if _, err := o.pool.Exec(ctx, `INSERT INTO user_auth (user_id, auth_key_hash, salt, encrypted_key_bundle, key_bundle_iv, recovery_verifier_hash)
			VALUES ($1, 'original', '\x01', '\x01', '\x01', $2)`, id, hash[:]); err != nil {
			t.Fatal(err)
		}
		return email
	}
	recoverAccount := func(email string, proof []byte) error {
		_, err := o.client.RecoverAccount(ctx, connect.NewRequest(&v1.RecoverAccountRequest{
			Email:                 email,
			NewAuthKey:            []byte("new-auth-key"),
			NewSalt:               []byte("salt"),
			NewEncryptedKeyBundle: []byte("bundle"),
			NewKeyBundleIv:        []byte("iv"),
			RecoveryVerifier:      proof,
			NewRecoveryVerifier:   verifier, // keep the same proof valid for the next call
		}))
		return err
	}
	authKeyHash := func(email string) string {
		t.Helper()
		var h string
		if err := o.pool.QueryRow(ctx, `SELECT a.auth_key_hash FROM user_auth a JOIN users u ON u.id = a.user_id WHERE u.email = $1`, email).Scan(&h); err != nil {
			t.Fatal(err)
		}
		return h
	}
	wrong := bytes.Repeat([]byte{9}, 32)

	// Redis healthy: recovery works, and the limit holds even for the right proof.
	limited := newAccount()
	if err := recoverAccount(limited, verifier); err != nil {
		t.Fatalf("recovery with Redis up: %v", err)
	}
	for i := 2; i <= recoveryRateLimitMax; i++ {
		wantCode(t, "wrong proof within the limit", recoverAccount(limited, wrong), connect.CodePermissionDenied)
	}
	wantCode(t, "over the limit", recoverAccount(limited, verifier), connect.CodeResourceExhausted)

	// Redis down: a fresh, unlimited account with the right proof is refused,
	// and nothing about it changes.
	email := newAccount()
	o.redis.Close()
	wantCode(t, "recovery with Redis down", recoverAccount(email, verifier), connect.CodeUnavailable)
	wantCode(t, "wrong proof with Redis down", recoverAccount(email, wrong), connect.CodeUnavailable)
	if got := authKeyHash(email); got != "original" {
		t.Fatalf("recovery went ahead without Redis: auth key hash is now %q", got)
	}
	var sessions int
	if err := o.pool.QueryRow(ctx, `SELECT count(*) FROM refresh_tokens r JOIN users u ON u.id = r.user_id WHERE u.email = $1`, email).Scan(&sessions); err != nil {
		t.Fatal(err)
	}
	if sessions != 0 {
		t.Fatalf("recovery without Redis created %d session(s)", sessions)
	}

	// Redis back: recovery works again, and the earlier limit still holds.
	if err := o.redis.Restart(); err != nil {
		t.Fatal(err)
	}
	if err := recoverAccount(email, verifier); err != nil {
		t.Fatalf("recovery after Redis is back: %v", err)
	}
	if authKeyHash(email) == "original" {
		t.Fatal("recovery after Redis is back didn't change the credentials")
	}
	wantCode(t, "limited account after Redis is back", recoverAccount(limited, verifier), connect.CodeResourceExhausted)
}
