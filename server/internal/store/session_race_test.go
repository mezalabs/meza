package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/testutil"
)

// A device that renews its session while the session is being ended must end up
// signed out, whichever of the two gets to the database first.
func TestEndingSessionDuringRenewal(t *testing.T) {
	all := []string{"phone", "laptop", "tablet"}
	for _, end := range []struct {
		name string
		run  func(ctx context.Context, pool *pgxpool.Pool, userID string) error
		kept []string
	}{
		{"revoke one device", func(ctx context.Context, pool *pgxpool.Pool, userID string) error {
			return NewDeviceStore(pool).DeleteDevice(ctx, userID, "laptop")
		}, []string{"phone", "tablet"}},
		{"revoke all others", func(ctx context.Context, pool *pgxpool.Pool, userID string) error {
			ids, err := NewDeviceStore(pool).DeleteAllOtherDevices(ctx, userID, "phone")
			if err == nil && len(ids) != 2 {
				return errors.New("want 2 devices revoked")
			}
			return err
		}, []string{"phone"}},
		{"log out", func(ctx context.Context, pool *pgxpool.Pool, userID string) error {
			return NewAuthStore(pool).DeleteRefreshTokensByDevice(ctx, userID, "laptop")
		}, []string{"phone", "tablet"}},
		{"end all sessions", func(ctx context.Context, pool *pgxpool.Pool, userID string) error {
			return NewAuthStore(pool).DeleteRefreshTokensByUser(ctx, userID)
		}, nil},
		{"recover account", func(ctx context.Context, pool *pgxpool.Pool, userID string) error {
			_, ended, err := NewAuthStore(pool).RecoverAccount(ctx, userID+"@example.test", "new", []byte{1},
				models.EncryptedBundle{EncryptedKeyBundle: []byte{1}, KeyBundleIV: []byte{1}},
				func([]byte) bool { return true }, "phone")
			if err == nil && len(ended) != 2 {
				return errors.New("want 2 devices ended")
			}
			return err
		}, []string{"phone"}},
		{"change password", func(ctx context.Context, pool *pgxpool.Pool, userID string) error {
			ended, err := NewAuthStore(pool).ChangePassword(ctx, userID, "h", "new", []byte{1},
				models.EncryptedBundle{EncryptedKeyBundle: []byte{1}, KeyBundleIV: []byte{1}}, "phone")
			if err == nil && len(ended) != 2 {
				return errors.New("want 2 devices ended")
			}
			return err
		}, []string{"phone"}},
	} {
		for _, order := range []struct {
			name, gate   string
			renewalFirst bool
		}{
			// Stopped with the old token deleted and the new one not stored.
			{"renewal first", "BEFORE INSERT ON refresh_tokens FOR EACH ROW", true},
			// Stopped with its snapshot taken and no token deleted.
			{"renewal second", "BEFORE DELETE ON refresh_tokens FOR EACH STATEMENT", false},
		} {
			t.Run(end.name+"/"+order.name, func(t *testing.T) {
				pool := newTestPool(t)
				ctx := context.Background()
				f := &fixture{pool: pool}
				userID := f.addUser(t, "race")
				f.exec(t, `INSERT INTO user_auth (user_id, auth_key_hash, salt, encrypted_key_bundle, key_bundle_iv)
				           VALUES ($1, 'h', '\x00', '\x00', '\x00')`, userID)
				s := NewAuthStore(pool)
				exp := time.Now().Add(time.Hour)
				for _, d := range all {
					f.exec(t, `INSERT INTO devices (id, user_id, platform) VALUES ($1, $2, 'web')`, d, userID)
					if err := s.StoreRefreshToken(ctx, d, userID, d, exp); err != nil {
						t.Fatal(err)
					}
				}

				gate := testutil.NewGate(t, pool, order.gate)
				renew := func(p *pgxpool.Pool) func() error {
					return func() error { return NewAuthStore(p).RotateRefreshToken(ctx, "laptop", "laptop-2", exp) }
				}
				finish := func(p *pgxpool.Pool) func() error {
					return func() error { return end.run(ctx, p, userID) }
				}
				var renewErr, endErr error
				if order.renewalFirst {
					renewErr, endErr = gate.Race(renew(gate.Pool), finish(pool))
					if renewErr != nil {
						t.Errorf("renewal: %v", renewErr)
					}
				} else {
					endErr, renewErr = gate.Race(finish(gate.Pool), renew(pool))
					if !errors.Is(renewErr, ErrNotFound) {
						t.Errorf("renewal: %v, want ErrNotFound", renewErr)
					}
				}
				if endErr != nil {
					t.Errorf("%s: %v", end.name, endErr)
				}

				for _, h := range []string{"laptop", "laptop-2"} {
					if err := s.RotateRefreshToken(ctx, h, "back-in", exp); !errors.Is(err, ErrNotFound) {
						t.Errorf("ended session renews with %q: %v, want ErrNotFound", h, err)
					}
				}
				for _, d := range end.kept {
					if err := s.RotateRefreshToken(ctx, d, d+"-2", exp); err != nil {
						t.Errorf("%s lost its session: %v", d, err)
					}
				}
				var left int
				if err := pool.QueryRow(ctx, `SELECT count(*) FROM refresh_tokens`).Scan(&left); err != nil {
					t.Fatal(err)
				}
				if left != len(end.kept) {
					t.Errorf("%d refresh tokens left, want %d", left, len(end.kept))
				}
			})
		}
	}
}

// A sign-in checked against a password that has since been replaced stores
// nothing.
func TestCreateSessionNeedsCurrentPassword(t *testing.T) {
	pool := newTestPool(t)
	ctx := context.Background()
	f := &fixture{pool: pool}
	userID := f.addUser(t, "stale")
	f.exec(t, `INSERT INTO user_auth (user_id, auth_key_hash, salt, encrypted_key_bundle, key_bundle_iv)
	           VALUES ($1, 'new', '\x00', '\x00', '\x00')`, userID)
	s := NewAuthStore(pool)
	device := &models.Device{ID: "laptop", UserID: userID, Platform: "web"}
	stored := func() (devices, tokens int) {
		t.Helper()
		if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM devices), (SELECT count(*) FROM refresh_tokens)`).Scan(&devices, &tokens); err != nil {
			t.Fatal(err)
		}
		return devices, tokens
	}

	if err := s.CreateSession(ctx, device, "old", "token", time.Now().Add(time.Hour)); !errors.Is(err, ErrCredentialsChanged) {
		t.Errorf("replaced password: %v, want ErrCredentialsChanged", err)
	}
	if d, n := stored(); d != 0 || n != 0 {
		t.Errorf("refused sign-in stored %d devices and %d tokens", d, n)
	}
	if err := s.CreateSession(ctx, device, "new", "token", time.Now().Add(time.Hour)); err != nil {
		t.Errorf("current password: %v", err)
	}
	if d, n := stored(); d != 1 || n != 1 {
		t.Errorf("sign-in stored %d devices and %d tokens, want 1 and 1", d, n)
	}
}
