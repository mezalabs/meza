package security

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"connectrpc.com/connect"
	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
)

// Exercise the real Connect decoder: a status translated by the client isn't
// evidence that a handler returned a particular permission decision.
func TestRPCErrorEvidence(t *testing.T) {
	for _, tc := range []struct {
		name              string
		status            int
		contentType, body string
		throttled, denied bool
	}{
		{"limiter", 429, "text/plain", "error", true, false},
		{"outage", 503, "text/plain", "error", false, false},
		{"server error with denial body", 500, "application/json", `{"code":"permission_denied"}`, false, false},
		{"non-RPC forbidden", 403, "text/plain", `{"code":"permission_denied"}`, false, false},
		{"RPC forbidden", 403, "application/json", `{"code":"permission_denied"}`, false, true},
		{"missing wire code", 403, "application/json", `{"message":"denied"}`, false, false},
		{"null code", 403, "application/json", `{"code":null}`, false, false},
		{"unknown code", 403, "application/json", `{"code":"bogus"}`, false, false},
		{"wrong status", 401, "application/json", `{"code":"permission_denied"}`, false, false},
		{"connection refused", 0, "", "", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", tc.contentType)
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			t.Cleanup(srv.Close)
			if tc.status == 0 {
				srv.Close()
			}
			client := mezav1connect.NewChatServiceClient(rpcHTTPClient{}, srv.URL)
			_, err := client.GetServer(t.Context(), connect.NewRequest(&v1.GetServerRequest{}))
			if err == nil || errors.Is(err, errHTTP429) != tc.throttled {
				t.Fatalf("HTTP %d: got %v, want error with throttled=%t", tc.status, err, tc.throttled)
			}
			if connect.IsWireError(err) != tc.denied || hasRPCCode(err, connect.CodePermissionDenied) != tc.denied || hasRPCCode(err, connect.CodeUnauthenticated) {
				t.Fatalf("HTTP %d: got %v (wire=%t), want explicit permission denial=%t", tc.status, err, connect.IsWireError(err), tc.denied)
			}
		})
	}
}
