package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/alicebob/miniredis/v2"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/federation"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// outage runs the auth service on real stores whose Postgres and Redis the
// test can take down and bring back.
type outage struct {
	svc     *authService
	client  mezav1connect.AuthServiceClient
	pool    *pgxpool.Pool // direct, so it works while the service's is down
	pg      *flakyProxy
	redis   *miniredis.Miniredis
	userID  string
	access  string
	refresh string
}

// flakyProxy forwards TCP to a server until it is taken down. Down, it
// refuses connections and drops the open ones, like a restarting server.
type flakyProxy struct {
	t      *testing.T
	addr   string
	target string

	mu    sync.Mutex
	ln    net.Listener
	conns []net.Conn
}

func newFlakyProxy(t *testing.T, target string) *flakyProxy {
	t.Helper()
	p := &flakyProxy{t: t, addr: "127.0.0.1:0", target: target}
	p.up()
	t.Cleanup(p.down)
	return p
}

func (p *flakyProxy) up() {
	p.t.Helper()
	ln, err := net.Listen("tcp", p.addr)
	if err != nil {
		p.t.Fatalf("proxy listen: %v", err)
	}
	p.mu.Lock()
	p.ln, p.addr = ln, ln.Addr().String()
	p.mu.Unlock()
	go func() {
		for {
			in, err := ln.Accept()
			if err != nil {
				return
			}
			out, err := net.Dial("tcp", p.target)
			if err != nil {
				in.Close()
				continue
			}
			p.mu.Lock()
			if p.ln != ln { // taken down while dialling
				in.Close()
				out.Close()
			} else {
				p.conns = append(p.conns, in, out)
			}
			p.mu.Unlock()
			go func() { io.Copy(out, in); out.Close() }()
			go func() { io.Copy(in, out); in.Close() }()
		}
	}()
}

func (p *flakyProxy) down() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ln != nil {
		p.ln.Close()
		p.ln = nil
	}
	for _, c := range p.conns {
		c.Close()
	}
	p.conns = nil
}

func newOutage(t *testing.T) *outage {
	t.Helper()
	ctx := context.Background()
	direct := testutil.NewPostgres(t)

	cfg := direct.Config()
	target := net.JoinHostPort(cfg.ConnConfig.Host, itoa(cfg.ConnConfig.Port))
	proxy := newFlakyProxy(t, target)
	addr, err := net.ResolveTCPAddr("tcp", proxy.addr)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.Host, cfg.ConnConfig.Port = "127.0.0.1", uint16(addr.Port)
	cfg.ConnConfig.Fallbacks = nil
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { rdb.Close() })

	svc := newAuthService(store.NewAuthStore(pool), store.NewDeviceStore(pool), testutil.TestHMACSecret, testutil.TestEd25519Keys)
	svc.tokenBlocklist = auth.NewTokenBlocklist(rdb)
	svc.blockRetrier = newDeviceBlockRetrier(svc.tokenBlocklist, store.NewDeviceBlockRetryStore(pool))
	mux := http.NewServeMux()
	mux.Handle(mezav1connect.NewAuthServiceHandler(svc, connect.WithInterceptors(
		auth.NewOptionalConnectInterceptor(testutil.TestEd25519Keys.PublicKey, auth.WithTokenBlocklist(svc.tokenBlocklist)))))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	o := &outage{
		svc:    svc,
		client: mezav1connect.NewAuthServiceClient(srv.Client(), srv.URL),
		pool:   direct, pg: proxy, redis: mr, userID: models.NewID(),
	}
	if _, err := direct.Exec(ctx, `INSERT INTO users (id, email, username) VALUES ($1, $1 || '@example.test', 'outage')`, o.userID); err != nil {
		t.Fatal(err)
	}
	o.access, o.refresh = o.signIn(t, "phone")
	return o
}

func itoa(port uint16) string {
	return (&net.TCPAddr{Port: int(port)}).String()[1:]
}

// signIn gives the user a session on another device.
func (o *outage) signIn(t *testing.T, device string) (access, refresh string) {
	t.Helper()
	ctx := context.Background()
	access, refresh, err := auth.GenerateTokenPairEd25519(o.userID, device, testutil.TestEd25519Keys, "", false)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.NewAuthStore(o.pool).StoreRefreshToken(ctx, hashToken(refresh), o.userID, device, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, err := o.pool.Exec(ctx, `INSERT INTO devices (id, user_id, platform) VALUES ($1, $2, 'web')`, device, o.userID); err != nil {
		t.Fatal(err)
	}
	return access, refresh
}

func (o *outage) listDevices(access string) error {
	req := connect.NewRequest(&v1.ListDevicesRequest{})
	req.Header().Set("Authorization", "Bearer "+access)
	_, err := o.client.ListDevices(context.Background(), req)
	return err
}

func (o *outage) rotate(refresh string) (*v1.RefreshTokenResponse, error) {
	res, err := o.client.RefreshToken(context.Background(), connect.NewRequest(&v1.RefreshTokenRequest{RefreshToken: refresh}))
	if err != nil {
		return nil, err
	}
	return res.Msg, nil
}

func wantCode(t *testing.T, what string, err error, want connect.Code) {
	t.Helper()
	if got := connect.CodeOf(err); err == nil || got != want {
		t.Errorf("%s: got %v (%v), want %v", what, got, err, want)
	}
}

// The outage of 2026-12-20: a restart took Redis and Postgres away under open
// sessions. No answer may say the session is over, and the same tokens must
// work once both are back.
func TestOpenSessionSurvivesOutage(t *testing.T) {
	for _, tc := range []struct {
		name            string
		redis, postgres bool
	}{
		{"redis down", true, false},
		{"postgres down", false, true},
		{"both down", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			o := newOutage(t)
			if err := o.listDevices(o.access); err != nil {
				t.Fatalf("before the outage: %v", err)
			}

			if tc.redis {
				o.redis.Close()
			}
			if tc.postgres {
				o.pg.down()
			}
			if tc.redis {
				wantCode(t, "request", o.listDevices(o.access), connect.CodeUnavailable)
			}
			if tc.postgres {
				_, err := o.rotate(o.refresh)
				wantCode(t, "refresh", err, connect.CodeUnavailable)
			}

			if tc.redis {
				if err := o.redis.Restart(); err != nil {
					t.Fatal(err)
				}
			}
			if tc.postgres {
				o.pg.up()
			}
			pair, err := o.rotate(o.refresh)
			if err != nil {
				t.Fatalf("refresh after the outage: %v", err)
			}
			if err := o.listDevices(pair.AccessToken); err != nil {
				t.Fatalf("request after the outage: %v", err)
			}
			// Still single use.
			_, err = o.rotate(o.refresh)
			wantCode(t, "used refresh token", err, connect.CodeUnauthenticated)
		})
	}
}

// A revoked device must be told so definitely, on both paths, so the client
// signs it out.
func TestRevokedDeviceIsRefused(t *testing.T) {
	for name, revoke := range map[string]func(o *outage, access string) error{
		"one device": func(o *outage, access string) error {
			req := connect.NewRequest(&v1.RevokeDeviceRequest{DeviceId: "laptop"})
			req.Header().Set("Authorization", "Bearer "+access)
			_, err := o.client.RevokeDevice(context.Background(), req)
			return err
		},
		"all other devices": func(o *outage, access string) error {
			req := connect.NewRequest(&v1.RevokeAllOtherDevicesRequest{})
			req.Header().Set("Authorization", "Bearer "+access)
			_, err := o.client.RevokeAllOtherDevices(context.Background(), req)
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			o := newOutage(t)
			access, refresh := o.signIn(t, "laptop")
			if err := revoke(o, o.access); err != nil {
				t.Fatal(err)
			}
			wantCode(t, "request", o.listDevices(access), connect.CodeUnauthenticated)
			_, err := o.rotate(refresh)
			wantCode(t, "refresh", err, connect.CodeUnauthenticated)
			// The device that revoked it is untouched.
			if _, err := o.rotate(o.refresh); err != nil {
				t.Errorf("revoking device's own refresh: %v", err)
			}
		})
	}
}

func TestExpiredRefreshTokenIsRefused(t *testing.T) {
	o := newOutage(t)
	if _, err := o.pool.Exec(context.Background(), `UPDATE refresh_tokens SET expires_at = now() - interval '1 minute'`); err != nil {
		t.Fatal(err)
	}
	_, err := o.rotate(o.refresh)
	wantCode(t, "refresh", err, connect.CodeUnauthenticated)
}

// The new token can't be stored, so the old one must not be used up.
func TestFailedStoreKeepsOldRefreshToken(t *testing.T) {
	o := newOutage(t)
	ctx := context.Background()
	if _, err := o.pool.Exec(ctx, `
		CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$;
		CREATE TRIGGER refuse BEFORE INSERT ON refresh_tokens FOR EACH ROW EXECUTE FUNCTION refuse()`); err != nil {
		t.Fatal(err)
	}
	_, err := o.rotate(o.refresh)
	wantCode(t, "refresh while storing fails", err, connect.CodeUnavailable)
	if _, err := o.pool.Exec(ctx, `DROP TRIGGER refuse ON refresh_tokens`); err != nil {
		t.Fatal(err)
	}
	if _, err := o.rotate(o.refresh); err != nil {
		t.Fatalf("old refresh token after a failed store: %v", err)
	}
}

// The database goes away while the renewal waits for a revocation of another
// device, or whatever else holds the user's session lock.
func TestOutageWhileWaitingKeepsOldRefreshToken(t *testing.T) {
	o := newOutage(t)
	ctx := context.Background()
	tx, err := o.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE`, o.userID); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { _, err := o.rotate(o.refresh); done <- err }()
	if testutil.WaitBlocked(t, o.pool, 1, done) {
		t.Fatalf("refresh didn't wait for the lock: %v", <-done)
	}
	o.pg.down()
	wantCode(t, "refresh", <-done, connect.CodeUnavailable)

	o.pg.up()
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := o.rotate(o.refresh); err != nil {
		t.Errorf("old refresh token after the outage: %v", err)
	}
}

// Federated refresh asks Redis whether the assertion was used before, and the
// home server for its keys. Failing to ask is not a rejection.
func TestFederationOutageIsNotARejection(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { rdb.Close() })
	s := &federationService{redisClient: rdb}
	assertion, err := auth.GenerateFederationAssertion("alice", "", "", testutil.TestEd25519Keys, "https://home.example", "https://host.example")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	mr.Close()
	wantCode(t, "redis down", s.checkJTIReplay(ctx, assertion), connect.CodeUnavailable)
	if err := mr.Restart(); err != nil {
		t.Fatal(err)
	}
	if err := s.checkJTIReplay(ctx, assertion); err != nil {
		t.Errorf("redis back: %v", err)
	}
	wantCode(t, "replayed", s.checkJTIReplay(ctx, assertion), connect.CodeAlreadyExists)
	wantCode(t, "garbage", s.checkJTIReplay(ctx, "garbage"), connect.CodeUnauthenticated)

	wantCode(t, "keys unavailable", assertionRefusal(fmt.Errorf("resolve: %w", federation.ErrKeysUnavailable)), connect.CodeUnavailable)
	wantCode(t, "bad signature", assertionRefusal(errors.New("bad signature")), connect.CodeUnauthenticated)
}

// setPassword gives the user credentials.
func (o *outage) setPassword(t *testing.T, authKey string) {
	t.Helper()
	hash, err := auth.HashPassword(authKey)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := o.pool.Exec(context.Background(), `INSERT INTO user_auth (user_id, auth_key_hash, salt, encrypted_key_bundle, key_bundle_iv)
		VALUES ($1, $2, '\x01', '\x01', '\x01')`, o.userID, hash); err != nil {
		t.Fatal(err)
	}
}
