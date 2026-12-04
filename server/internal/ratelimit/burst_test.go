package ratelimit

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/synctest"
	"time"
)

// Exercise the real middleware with chat's explicit inputs, not wall-clock load
// or a model of the bucket. Keep New's periodic cleanup outside the clock bubble.
func TestChatBurstAndRefill(t *testing.T) {
	limiter := New(50, 50)
	synctest.Test(t, func(t *testing.T) {
		calls := 0
		handler := limiter.Wrap(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			calls++
			w.WriteHeader(http.StatusNoContent)
		}))
		probe := func(peer string, want int) {
			t.Helper()
			req := httptest.NewRequest("POST", "/", nil)
			req.RemoteAddr = peer
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, req)
			if w.Code != want {
				t.Fatalf("%s: got HTTP %d, want %d", peer, w.Code, want)
			}
		}
		const peer = "192.0.2.1:1234"
		for range 50 {
			probe(peer, http.StatusNoContent)
		}
		for range 50 {
			probe(peer, http.StatusTooManyRequests)
		}
		probe("192.0.2.2:1234", http.StatusNoContent)
		time.Sleep(19 * time.Millisecond)
		probe(peer, http.StatusTooManyRequests)
		time.Sleep(time.Millisecond)
		probe(peer, http.StatusNoContent)
		probe(peer, http.StatusTooManyRequests)
		if calls != 52 {
			t.Fatalf("downstream calls = %d, want 52", calls)
		}
	})
}
