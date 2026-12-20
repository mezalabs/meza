package main

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/time/rate"
)

// --- fakes ---

type memBucket struct {
	mu   sync.Mutex
	objs map[string][]byte
	puts int
}

func (b *memBucket) StatObject(_ context.Context, key string) (int64, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	o, ok := b.objs[key]
	if !ok {
		return 0, errors.New("not found")
	}
	return int64(len(o)), nil
}

func (b *memBucket) PutObject(_ context.Context, key string, data []byte, _ string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.objs[key] = data
	b.puts++
	return nil
}

type fakeSigner struct{}

func (fakeSigner) GeneratePresignedGET(_ context.Context, key, _ string, _ time.Duration, _ bool) (string, error) {
	return "https://bucket.test/" + key + "?sig=x", nil
}

type cacheEntry struct {
	value string
	ttl   time.Duration
}

type memCache struct {
	mu sync.Mutex
	m  map[string]cacheEntry
}

func (c *memCache) Get(_ context.Context, key string) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.m[key].value, nil
}

func (c *memCache) Set(_ context.Context, key, value string, ttl time.Duration) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.m[key] = cacheEntry{value, ttl}
	return nil
}

// expire drops an entry, as Redis does when its TTL runs out.
func (c *memCache) expire(key string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.m, key)
}

type upstream struct {
	srv   *httptest.Server
	hits  atomic.Int32
	paths chan string
}

func newUpstream(t *testing.T, h http.HandlerFunc) *upstream {
	t.Helper()
	u := &upstream{paths: make(chan string, 64)}
	u.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u.hits.Add(1)
		u.paths <- r.URL.RequestURI()
		h(w, r)
	}))
	t.Cleanup(u.srv.Close)
	return u
}

func pngBytes(t *testing.T) []byte { return pngOfSize(t, 4, 4) }

func pngOfSize(t *testing.T, w, h int) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, w, h))); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func servePNG(t *testing.T) http.HandlerFunc {
	b := pngBytes(t)
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		w.Write(b)
	}
}

type harness struct {
	proxy  *githubAvatarProxy
	bucket *memBucket
	cache  *memCache
	up     *upstream
}

func newHarness(t *testing.T, h http.HandlerFunc) *harness {
	t.Helper()
	up := newUpstream(t, h)
	bucket := &memBucket{objs: map[string][]byte{}}
	cache := &memCache{m: map[string]cacheEntry{}}
	p := newGitHubAvatarProxy(bucket, fakeSigner{}, cache)
	// The test server is on loopback, which the SSRF-safe client refuses;
	// keep its other settings (timeout, no redirects).
	p.base = up.srv.URL
	p.client = &http.Client{Timeout: githubAvatarFetchTimeout, CheckRedirect: p.client.CheckRedirect}
	p.process = func(b []byte) ([]byte, error) { return append([]byte("webp:"), b[:8]...), nil }
	p.limiter = rate.NewLimiter(rate.Inf, 0)
	return &harness{proxy: p, bucket: bucket, cache: cache, up: up}
}

func (h *harness) get(path string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	h.proxy.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
	return w
}

const testAvatarPath = githubAvatarPrefix + "583231"

// --- tests ---

func TestParseGitHubUserID(t *testing.T) {
	for _, ok := range []string{"1", "583231", "999999999999"} {
		if _, got := parseGitHubUserID(ok); !got {
			t.Errorf("parseGitHubUserID(%q) rejected", ok)
		}
	}
	for _, bad := range []string{
		"", "0", "01", "-1", "+1", "1a", "1 ", " 1", "1.0", "1e3",
		"1234567890123", // too long
		"１",             // full-width digit
		"1/2", "../1", "..%2f1", "1%00", "1?x=1", "1#x",
		"octocat",
	} {
		if _, got := parseGitHubUserID(bad); got {
			t.Errorf("parseGitHubUserID(%q) accepted", bad)
		}
	}
}

func TestGitHubAvatarURLIsBuiltFromIDOnly(t *testing.T) {
	if got, want := githubAvatarURL(githubAvatarBase, "583231"), "https://avatars.githubusercontent.com/u/583231?s=192&v=4"; got != want {
		t.Fatalf("githubAvatarURL = %q, want %q", got, want)
	}

	h := newHarness(t, servePNG(t))
	if w := h.get(testAvatarPath); w.Code != http.StatusFound {
		t.Fatalf("status %d, want 302", w.Code)
	}
	if got := <-h.up.paths; got != "/u/583231?s=192&v=4" {
		t.Fatalf("upstream request %q", got)
	}

	// Anything after the prefix that isn't a bare ID never reaches upstream.
	for _, p := range []string{
		githubAvatarPrefix,
		githubAvatarPrefix + "583231/extra",
		githubAvatarPrefix + "..%2f..%2fadmin",
		githubAvatarPrefix + "583231.png",
		githubAvatarPrefix + "octocat",
	} {
		if w := h.get(p); w.Code != http.StatusNotFound {
			t.Errorf("%s: status %d, want 404", p, w.Code)
		}
	}
	if n := h.up.hits.Load(); n != 1 {
		t.Fatalf("upstream hit %d times, want 1", n)
	}
}

func TestGitHubAvatarRedirectsToStoredCopy(t *testing.T) {
	h := newHarness(t, servePNG(t))
	w := h.get(testAvatarPath)
	if w.Code != http.StatusFound {
		t.Fatalf("status %d, want 302", w.Code)
	}
	if loc := w.Header().Get("Location"); loc != "https://bucket.test/ext/github-avatar/583231.webp?sig=x" {
		t.Fatalf("Location %q", loc)
	}
	if got := string(h.bucket.objs["ext/github-avatar/583231.webp"]); !strings.HasPrefix(got, "webp:") {
		t.Fatalf("stored %q, want the processed image", got)
	}
	if e := h.cache.m[githubAvatarCacheKey("583231")]; e.value != imageStateFresh || e.ttl != githubAvatarFresh {
		t.Fatalf("cache entry %+v", e)
	}
}

func TestGitHubAvatarSizeLimit(t *testing.T) {
	big := append(pngBytes(t), make([]byte, githubAvatarMaxBytes)...)
	cases := map[string]http.HandlerFunc{
		"body over the cap": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "image/png")
			// Streamed, so no Content-Length: the read limit catches it.
			w.(http.Flusher).Flush()
			w.Write(big)
		},
		"declared length over the cap": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "image/png")
			w.Header().Set("Content-Length", strconv.Itoa(len(big)))
			w.Write(big)
		},
	}
	for name, handler := range cases {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, handler)
			if w := h.get(testAvatarPath); w.Code != http.StatusNotFound {
				t.Fatalf("status %d, want 404", w.Code)
			}
			if h.bucket.puts != 0 {
				t.Fatal("stored an oversized avatar")
			}
		})
	}

	// Exactly at the cap is fine.
	atCap := append(pngBytes(t), make([]byte, githubAvatarMaxBytes)...)[:githubAvatarMaxBytes]
	h := newHarness(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		w.Write(atCap)
	})
	if w := h.get(testAvatarPath); w.Code != http.StatusFound {
		t.Fatalf("at the cap: status %d, want 302", w.Code)
	}
}

func TestGitHubAvatarTypeAllowlist(t *testing.T) {
	png := pngBytes(t)
	svg := []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`)
	html := []byte(`<!doctype html><html><body>hi</body></html>`)
	cases := []struct {
		name     string
		declared string
		body     []byte
		want     int
	}{
		{"png", "image/png", png, http.StatusFound},
		{"png with parameters", "image/png; charset=binary", png, http.StatusFound},
		{"svg", "image/svg+xml", svg, http.StatusNotFound},
		{"html declared as png", "image/png", html, http.StatusNotFound},
		{"png declared as html", "text/html", png, http.StatusNotFound},
		{"no type", "", png, http.StatusNotFound},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			h := newHarness(t, func(w http.ResponseWriter, _ *http.Request) {
				w.Header()["Content-Type"] = []string{c.declared}
				w.Write(c.body)
			})
			if w := h.get(testAvatarPath); w.Code != c.want {
				t.Fatalf("status %d, want %d", w.Code, c.want)
			}
		})
	}
}

func TestGitHubAvatarRejectsProcessingFailure(t *testing.T) {
	h := newHarness(t, servePNG(t))
	h.proxy.process = func([]byte) ([]byte, error) { return nil, errors.New("not an image") }
	if w := h.get(testAvatarPath); w.Code != http.StatusNotFound {
		t.Fatalf("status %d, want 404", w.Code)
	}
	if h.bucket.puts != 0 {
		t.Fatal("stored an image that failed to process")
	}
}

func TestGitHubAvatarFollowsNoRedirects(t *testing.T) {
	h := newHarness(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://169.254.169.254/latest/meta-data", http.StatusFound)
	})
	if w := h.get(testAvatarPath); w.Code != http.StatusNotFound {
		t.Fatalf("status %d, want 404", w.Code)
	}
	if n := h.up.hits.Load(); n != 1 {
		t.Fatalf("upstream hit %d times, want 1", n)
	}
}

func TestGitHubAvatarCaching(t *testing.T) {
	h := newHarness(t, servePNG(t))
	for range 3 {
		if w := h.get(testAvatarPath); w.Code != http.StatusFound {
			t.Fatalf("status %d, want 302", w.Code)
		}
	}
	if n := h.up.hits.Load(); n != 1 {
		t.Fatalf("fresh avatar fetched %d times, want 1", n)
	}

	// Once the fresh marker expires, the next request refetches.
	h.cache.expire(githubAvatarCacheKey("583231"))
	if w := h.get(testAvatarPath); w.Code != http.StatusFound {
		t.Fatalf("status %d, want 302", w.Code)
	}
	if n := h.up.hits.Load(); n != 2 {
		t.Fatalf("stale avatar fetched %d times in total, want 2", n)
	}
}

func TestGitHubAvatarOneFetchForConcurrentReaders(t *testing.T) {
	release := make(chan struct{})
	b := pngBytes(t)
	h := newHarness(t, func(w http.ResponseWriter, _ *http.Request) {
		<-release
		w.Header().Set("Content-Type", "image/png")
		w.Write(b)
	})
	var wg sync.WaitGroup
	codes := make(chan int, 8)
	for range 8 {
		wg.Go(func() { codes <- h.get(testAvatarPath).Code })
	}
	// Let every reader reach the fetch before upstream answers.
	time.Sleep(100 * time.Millisecond)
	close(release)
	wg.Wait()
	close(codes)
	for c := range codes {
		if c != http.StatusFound {
			t.Fatalf("status %d, want 302", c)
		}
	}
	if n := h.up.hits.Load(); n != 1 {
		t.Fatalf("upstream hit %d times, want 1", n)
	}
}

func TestGitHubAvatarFallback(t *testing.T) {
	var fail atomic.Bool
	ok := servePNG(t)
	h := newHarness(t, func(w http.ResponseWriter, r *http.Request) {
		if fail.Load() {
			http.Error(w, "boom", http.StatusInternalServerError)
			return
		}
		ok(w, r)
	})
	key := githubAvatarCacheKey("583231")

	// Nothing stored and upstream down: 404, and the miss is remembered so
	// readers don't each retry.
	fail.Store(true)
	if w := h.get(testAvatarPath); w.Code != http.StatusNotFound {
		t.Fatalf("status %d, want 404", w.Code)
	}
	if e := h.cache.m[key]; e.value != imageStateMiss || e.ttl != githubAvatarRetry {
		t.Fatalf("cache entry %+v, want a miss for %v", e, githubAvatarRetry)
	}
	if w := h.get(testAvatarPath); w.Code != http.StatusNotFound || h.up.hits.Load() != 1 {
		t.Fatalf("remembered miss: status %d after %d fetches", w.Code, h.up.hits.Load())
	}

	// Upstream back: stored.
	fail.Store(false)
	h.cache.expire(key)
	if w := h.get(testAvatarPath); w.Code != http.StatusFound {
		t.Fatalf("status %d, want 302", w.Code)
	}

	// Stale and upstream down: the stored copy is served, retried later.
	fail.Store(true)
	h.cache.expire(key)
	if w := h.get(testAvatarPath); w.Code != http.StatusFound {
		t.Fatalf("stale copy: status %d, want 302", w.Code)
	}
	if e := h.cache.m[key]; e.value != imageStateFresh || e.ttl != githubAvatarRetry {
		t.Fatalf("cache entry %+v, want fresh for %v", e, githubAvatarRetry)
	}
}

func TestGitHubAvatarFetchBudget(t *testing.T) {
	h := newHarness(t, servePNG(t))
	h.proxy.limiter = rate.NewLimiter(0, 0) // no fetches allowed

	// Over budget with nothing stored: 404 without asking upstream, and no
	// miss recorded, so a later request can still fetch it.
	if w := h.get(testAvatarPath); w.Code != http.StatusNotFound {
		t.Fatalf("status %d, want 404", w.Code)
	}
	if h.up.hits.Load() != 0 {
		t.Fatal("fetched while over budget")
	}
	if e, ok := h.cache.m[githubAvatarCacheKey("583231")]; ok {
		t.Fatalf("cached %+v while over budget", e)
	}

	// Over budget with a stale copy: served.
	h.bucket.objs[githubAvatarKey("583231")] = []byte("webp:old")
	if w := h.get(testAvatarPath); w.Code != http.StatusFound {
		t.Fatalf("stale copy: status %d, want 302", w.Code)
	}
}

func TestGitHubAvatarMethods(t *testing.T) {
	h := newHarness(t, servePNG(t))
	w := httptest.NewRecorder()
	h.proxy.ServeHTTP(w, httptest.NewRequest(http.MethodPost, testAvatarPath, nil))
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST: status %d, want 405", w.Code)
	}
}
