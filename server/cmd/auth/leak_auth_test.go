package main

import (
	"bytes"
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// leakAuthCreateUser inserts a local user with a real-sized recovery bundle
// (AES-GCM over the 64-byte identity: 80 bytes), as the apps upload.
func leakAuthCreateUser(t *testing.T, as *store.AuthStore, email, username string) *models.User {
	t.Helper()
	salt := bytes.Repeat([]byte{0x5a}, 16)
	u, err := as.CreateUser(context.Background(), &models.User{
		ID:          models.NewID(),
		Email:       email,
		Username:    username,
		DisplayName: username,
		CreatedAt:   time.Now(),
	}, "hash", salt, models.EncryptedBundle{
		EncryptedKeyBundle:         bytes.Repeat([]byte{1}, 80),
		KeyBundleIV:                bytes.Repeat([]byte{2}, 12),
		RecoveryEncryptedKeyBundle: bytes.Repeat([]byte{3}, 80),
		RecoveryKeyBundleIV:        bytes.Repeat([]byte{4}, 12),
	})
	if err != nil {
		t.Fatalf("create user: %v", err)
	}
	return u
}

// An unauthenticated caller must not learn whether an email has an account.
// GetRecoveryBundle answers unknown emails with a 32-byte fake, real ones
// with the 80-byte bundle, and its salt equals GetSalt's for real accounts
// only.
func TestLeak_GetRecoveryBundleRevealsEmailExists(t *testing.T) {
	pool := testutil.NewPostgres(t)
	as := store.NewAuthStore(pool)
	svc := newAuthService(as, store.NewDeviceStore(pool), testutil.TestHMACSecret, testutil.TestEd25519Keys)
	svc.redisClient = redis.NewClient(&redis.Options{Addr: miniredis.RunT(t).Addr()})
	leakAuthCreateUser(t, as, "victim@example.com", "victim")
	ctx := context.Background()

	get := func(email string) *v1.GetRecoveryBundleResponse {
		res, err := svc.GetRecoveryBundle(ctx, connect.NewRequest(&v1.GetRecoveryBundleRequest{Email: email}))
		if err != nil {
			t.Fatalf("GetRecoveryBundle(%s): %v", email, err)
		}
		return res.Msg
	}
	salt := func(id string) []byte {
		res, err := svc.GetSalt(ctx, connect.NewRequest(&v1.GetSaltRequest{Identifier: id}))
		if err != nil {
			t.Fatalf("GetSalt(%s): %v", id, err)
		}
		return res.Msg.Salt
	}

	real, fake := get("victim@example.com"), get("nobody@example.com")
	if len(real.RecoveryEncryptedKeyBundle) != len(fake.RecoveryEncryptedKeyBundle) {
		t.Errorf("bundle length tells accounts apart: existing email %d bytes, unknown email %d bytes",
			len(real.RecoveryEncryptedKeyBundle), len(fake.RecoveryEncryptedKeyBundle))
	}
	realMatches := bytes.Equal(real.Salt, salt("victim@example.com"))
	fakeMatches := bytes.Equal(fake.Salt, salt("nobody@example.com"))
	if realMatches != fakeMatches {
		t.Errorf("GetRecoveryBundle.salt == GetSalt(email) is %v for an existing email, %v for an unknown one", realMatches, fakeMatches)
	}
}
