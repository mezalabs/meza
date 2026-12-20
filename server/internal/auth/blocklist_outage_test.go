package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

// A blocklist that can't be read refuses the request, since the device may be
// revoked, but says "unavailable": clients take "unauthenticated" as the end
// of the session.
func TestBlocklistOutageIsNotARevocation(t *testing.T) {
	keys := testEd25519Keys(t)
	access, _, err := GenerateTokenPairEd25519("user", "device", keys, "", false)
	if err != nil {
		t.Fatal(err)
	}
	viaConnect := func(new func(b *TokenBlocklist) connect.UnaryInterceptorFunc) func(*TokenBlocklist) (bool, int) {
		return func(b *TokenBlocklist) (called bool, status int) {
			h := http.Header{}
			h.Set("Authorization", "Bearer "+access)
			_, err := new(b)(func(context.Context, connect.AnyRequest) (connect.AnyResponse, error) {
				called = true
				return nil, nil
			})(context.Background(), &fakeRequest{headers: h})
			switch {
			case err == nil:
				return called, http.StatusOK
			case connect.CodeOf(err) == connect.CodeUnavailable:
				return called, http.StatusServiceUnavailable
			case connect.CodeOf(err) == connect.CodeUnauthenticated:
				return called, http.StatusUnauthorized
			}
			t.Errorf("unexpected error %v", err)
			return called, 0
		}
	}
	for name, do := range map[string]func(*TokenBlocklist) (bool, int){
		"interceptor": viaConnect(func(b *TokenBlocklist) connect.UnaryInterceptorFunc {
			return NewConnectInterceptor(keys.PublicKey, WithTokenBlocklist(b))
		}),
		"optional interceptor": viaConnect(func(b *TokenBlocklist) connect.UnaryInterceptorFunc {
			return NewOptionalConnectInterceptor(keys.PublicKey, WithTokenBlocklist(b))
		}),
		"http": func(b *TokenBlocklist) (called bool, status int) {
			h := RequireHTTPAuth(keys.PublicKey, WithHTTPTokenBlocklist(b))(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }))
			req := httptest.NewRequest(http.MethodGet, "/media/x", nil)
			req.Header.Set("Authorization", "Bearer "+access)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			return called, rec.Code
		},
	} {
		t.Run(name, func(t *testing.T) {
			mr := miniredis.RunT(t)
			rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
			defer rdb.Close()
			b := NewTokenBlocklist(rdb)
			check := func(when string, want int) {
				t.Helper()
				called, status := do(b)
				if status != want || called != (want == http.StatusOK) {
					t.Errorf("%s: status %d, handler called %v; want %d", when, status, called, want)
				}
			}

			check("redis up", http.StatusOK)
			mr.Close()
			check("redis down", http.StatusServiceUnavailable)
			if err := mr.Restart(); err != nil {
				t.Fatal(err)
			}
			check("redis back", http.StatusOK)
			if err := b.BlockDevice(context.Background(), "device", time.Minute); err != nil {
				t.Fatal(err)
			}
			check("revoked", http.StatusUnauthorized)
		})
	}
}

// slowOnce holds up the first check past the check's deadline.
type slowOnce struct{ calls int }

func (*slowOnce) DialHook(next redis.DialHook) redis.DialHook { return next }
func (*slowOnce) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return next
}
func (s *slowOnce) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		if cmd.Name() != "exists" { // connection setup
			return next(ctx, cmd)
		}
		if s.calls++; s.calls == 1 {
			<-ctx.Done()
			cmd.SetErr(ctx.Err())
			return ctx.Err()
		}
		return next(ctx, cmd)
	}
}

func TestOneSlowBlocklistReplyDoesNotFailTheRequest(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	defer rdb.Close()
	hook := &slowOnce{}
	rdb.AddHook(hook)
	if err := NewTokenBlocklist(rdb).CheckDevice(context.Background(), "device"); err != nil {
		t.Errorf("after one slow reply: %v", err)
	}
	if hook.calls != 2 {
		t.Errorf("%d attempts, want 2", hook.calls)
	}
}
