package main

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/alicebob/miniredis/v2"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// Where the sessions gate stops: a sign-in with its device stored and its
// refresh token not, and a recovery or revocation with no token deleted yet.
const (
	gateStoringToken   = "BEFORE INSERT ON refresh_tokens FOR EACH ROW"
	gateDeletingTokens = "BEFORE DELETE ON refresh_tokens FOR EACH STATEMENT"
)

// sessionRace is one user, with an auth service to race against another one
// that stops at a gate.
type sessionRace struct {
	pool          *pgxpool.Pool
	gate          *testutil.Gate
	gated, direct *authService
	userID        string
	verifier      []byte
}

func newSessionRace(t *testing.T, gate string) *sessionRace {
	t.Helper()
	ctx := context.Background()
	r := &sessionRace{pool: testutil.NewPostgres(t), userID: models.NewID(), verifier: make([]byte, 32)}
	r.gate = testutil.NewGate(t, r.pool, gate)
	rdb := redis.NewClient(&redis.Options{Addr: miniredis.RunT(t).Addr()})
	t.Cleanup(func() { rdb.Close() })
	service := func(pool *pgxpool.Pool) *authService {
		svc := newAuthService(store.NewAuthStore(pool), store.NewDeviceStore(pool), testutil.TestHMACSecret, testutil.TestEd25519Keys)
		svc.redisClient = rdb
		return svc
	}
	r.gated, r.direct = service(r.gate.Pool), service(r.pool)

	hash, err := auth.HashPassword("old password")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.NewAuthStore(r.pool).CreateUser(ctx, &models.User{ID: r.userID, Email: "race@example.test", Username: "race"},
		hash, []byte{1}, models.EncryptedBundle{EncryptedKeyBundle: []byte{1}, KeyBundleIV: []byte{1},
			RecoveryVerifierHash: hashRecoveryVerifier(r.verifier)}); err != nil {
		t.Fatal(err)
	}
	return r
}

func (r *sessionRace) login(svc *authService) func() error {
	return func() error {
		_, err := svc.Login(context.Background(), connect.NewRequest(&v1.LoginRequest{
			Identifier: "race", AuthKey: []byte("old password"),
		}))
		return err
	}
}

func (r *sessionRace) recover(svc *authService) func() error {
	return func() error {
		_, err := svc.RecoverAccount(context.Background(), connect.NewRequest(&v1.RecoverAccountRequest{
			Email: "race@example.test", NewAuthKey: []byte("new password"), NewSalt: []byte{1},
			NewEncryptedKeyBundle: []byte{1}, NewKeyBundleIv: []byte{1},
			RecoveryVerifier: r.verifier, NewRecoveryVerifier: r.verifier,
		}))
		return err
	}
}

func (r *sessionRace) changePassword(svc *authService) func() error {
	return func() error {
		ctx := auth.ContextWithDeviceID(auth.ContextWithUserID(context.Background(), r.userID), "phone")
		_, err := svc.ChangePassword(ctx, connect.NewRequest(&v1.ChangePasswordRequest{
			OldAuthKey: []byte("old password"), NewAuthKey: []byte("new password"), NewSalt: []byte{2},
			NewEncryptedKeyBundle: []byte{2}, NewKeyBundleIv: []byte{2},
		}))
		return err
	}
}

func (r *sessionRace) count(t *testing.T, query string) int {
	t.Helper()
	var n int
	if err := r.pool.QueryRow(context.Background(), query).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// Recovery replaces the password and ends every session, so a sign-in with the
// old password may not outlive it.
func TestLoginWithOldPasswordDuringRecovery(t *testing.T) {
	const tokens = `SELECT count(*) FROM refresh_tokens`
	t.Run("login first", func(t *testing.T) {
		r := newSessionRace(t, gateStoringToken)
		loginErr, recoverErr := r.gate.Race(r.login(r.gated), r.recover(r.direct))
		if loginErr != nil || recoverErr != nil {
			t.Errorf("login: %v, recovery: %v, want both to succeed", loginErr, recoverErr)
		}
		if n := r.count(t, tokens); n != 1 {
			t.Errorf("%d sessions left, want only the recovery's", n)
		}
	})
	t.Run("recovery first", func(t *testing.T) {
		r := newSessionRace(t, gateDeletingTokens)
		recoverErr, loginErr := r.gate.Race(r.recover(r.gated), r.login(r.direct))
		if recoverErr != nil {
			t.Errorf("recovery: %v", recoverErr)
		}
		wantCode(t, "login", loginErr, connect.CodeUnauthenticated)
		if n := r.count(t, tokens); n != 1 {
			t.Errorf("%d sessions left, want only the recovery's", n)
		}
	})
	t.Run("two recoveries", func(t *testing.T) {
		r := newSessionRace(t, gateStoringToken)
		first, second := r.gate.Race(r.recover(r.gated), r.recover(r.direct))
		if first != nil || second != nil {
			t.Errorf("recoveries: %v, %v, want both to succeed", first, second)
		}
		if n := r.count(t, tokens); n != 1 {
			t.Errorf("%d sessions left, want only the second recovery's", n)
		}
	})
}

// A sign-in is revoked whole or not at all: never a refresh token whose device
// is gone from the list, and so can't be revoked again.
func TestLoginDuringRevokeAllOthers(t *testing.T) {
	const orphans = `SELECT count(*) FROM refresh_tokens r WHERE NOT EXISTS (SELECT 1 FROM devices d WHERE d.id = r.device_id)`
	revoke := func(r *sessionRace, pool *pgxpool.Pool) func() error {
		return func() error {
			_, err := store.NewDeviceStore(pool).DeleteAllOtherDevices(context.Background(), r.userID, "phone")
			return err
		}
	}
	for name, race := range map[string]func(r *sessionRace) (error, error){
		gateStoringToken:   func(r *sessionRace) (error, error) { return r.gate.Race(r.login(r.gated), revoke(r, r.pool)) },
		gateDeletingTokens: func(r *sessionRace) (error, error) { return r.gate.Race(revoke(r, r.gate.Pool), r.login(r.direct)) },
	} {
		t.Run(name, func(t *testing.T) {
			r := newSessionRace(t, name)
			if first, second := race(r); first != nil || second != nil {
				t.Errorf("got %v, %v, want both to succeed", first, second)
			}
			if n := r.count(t, orphans); n != 0 {
				t.Errorf("%d refresh tokens without a device, want 0", n)
			}
		})
	}
}

// Nor may it outlive a password change.
func TestLoginWithOldPasswordDuringPasswordChange(t *testing.T) {
	const others = `SELECT (SELECT count(*) FROM refresh_tokens WHERE device_id != 'phone') + (SELECT count(*) FROM devices WHERE id != 'phone')`
	race := func(t *testing.T, gate string) *sessionRace {
		r := newSessionRace(t, gate)
		if err := store.NewAuthStore(r.pool).StoreRefreshToken(context.Background(), "own", r.userID, "phone", time.Now().Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		return r
	}
	check := func(t *testing.T, r *sessionRace) {
		t.Helper()
		if n := r.count(t, others); n != 0 {
			t.Errorf("%d devices and sessions left besides the one that changed it", n)
		}
		if n := r.count(t, `SELECT count(*) FROM refresh_tokens WHERE token_hash = 'own'`); n != 1 {
			t.Error("the device that changed the password lost its session")
		}
	}
	t.Run("login first", func(t *testing.T) {
		r := race(t, gateStoringToken)
		loginErr, changeErr := r.gate.Race(r.login(r.gated), r.changePassword(r.direct))
		if loginErr != nil || changeErr != nil {
			t.Errorf("login: %v, change: %v, want both to succeed", loginErr, changeErr)
		}
		check(t, r)
	})
	t.Run("change first", func(t *testing.T) {
		r := race(t, gateDeletingTokens)
		changeErr, loginErr := r.gate.Race(r.changePassword(r.gated), r.login(r.direct))
		if changeErr != nil {
			t.Errorf("change: %v", changeErr)
		}
		wantCode(t, "login", loginErr, connect.CodeUnauthenticated)
		check(t, r)
	})
	t.Run("two changes", func(t *testing.T) {
		r := race(t, gateDeletingTokens)
		first, second := r.gate.Race(r.changePassword(r.gated), r.changePassword(r.direct))
		if first != nil {
			t.Errorf("first change: %v", first)
		}
		wantCode(t, "second change", second, connect.CodePermissionDenied)
		check(t, r)
	})
}
