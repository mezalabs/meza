package main

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mezalabs/meza/internal/imageproxy"
	"github.com/mezalabs/meza/internal/imaging"
	"golang.org/x/time/rate"
)

const testImageHost = "https://images.example"

type extHarness struct {
	proxy   *imageProxy
	signer  *imageproxy.Signer
	bucket  *memBucket
	cache   *memCache
	hits    atomic.Int32
	refused atomic.Int32 // connections the SSRF-safe dialer turned down
}

// newExtHarness serves images.example from a local TLS server. Every other
// host goes through the proxy's own SSRF-safe dialer, untouched.
func newExtHarness(t *testing.T, h http.HandlerFunc) *extHarness {
	t.Helper()
	signer, err := imageproxy.NewSigner("0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	e := &extHarness{
		signer: signer,
		bucket: &memBucket{objs: map[string][]byte{}},
		cache:  &memCache{m: map[string]cacheEntry{}},
	}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		e.hits.Add(1)
		h(w, r)
	}))
	t.Cleanup(srv.Close)

	e.proxy = newExternalImageProxy(signer, e.bucket, fakeSigner{}, e.cache)
	e.proxy.process = func(b []byte) ([]byte, error) { return append([]byte("webp:"), b[:8]...), nil }
	e.proxy.limiter = rate.NewLimiter(rate.Inf, 0)
	tr := e.proxy.client.Transport.(*http.Transport).Clone()
	safeDial := tr.DialContext
	tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr == "images.example:443" {
			return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
		}
		c, err := safeDial(ctx, network, addr)
		if err != nil && strings.Contains(err.Error(), "blocked IP") {
			e.refused.Add(1)
		}
		return c, err
	}
	e.proxy.client.Transport = tr
	return e
}

func (e *extHarness) get(path string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	e.proxy.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
	return w
}

func (e *extHarness) wantMiss(t *testing.T, url string) {
	t.Helper()
	if w := e.get(e.signer.Path(url)); w.Code != http.StatusNotFound {
		t.Errorf("%s: status %d, want 404", url, w.Code)
	}
	if e.bucket.puts != 0 {
		t.Errorf("%s: something was stored", url)
	}
}

func TestExternalImageServesStoredCopy(t *testing.T) {
	e := newExtHarness(t, servePNG(t))
	path := e.signer.Path(testImageHost + "/a.png?v=1")
	for range 3 {
		w := e.get(path)
		if w.Code != http.StatusFound {
			t.Fatalf("status %d, want 302", w.Code)
		}
		loc := w.Header().Get("Location")
		if !strings.HasPrefix(loc, "https://bucket.test/ext/image/") || strings.Contains(loc, "images.example") {
			t.Fatalf("Location %q", loc)
		}
	}
	if n := e.hits.Load(); n != 1 {
		t.Fatalf("fetched %d times, want 1", n)
	}
	for _, o := range e.bucket.objs {
		if !strings.HasPrefix(string(o), "webp:") {
			t.Fatalf("stored %q, want the processed image", o)
		}
	}

	// A stored image is never fetched again, even once Redis forgets it: that
	// would tell the host the message is still being read.
	for k := range e.cache.m {
		e.cache.expire(k)
	}
	if w := e.get(path); w.Code != http.StatusFound || e.hits.Load() != 1 {
		t.Fatalf("after expiry: status %d, %d fetches; want 302, 1", w.Code, e.hits.Load())
	}
}

func TestExternalImageNeedsSignature(t *testing.T) {
	e := newExtHarness(t, servePNG(t))
	good := e.signer.Path(testImageHost + "/a.png")
	sig, _, _ := strings.Cut(strings.TrimPrefix(good, imageproxy.PathPrefix), "/")
	_, otherURL, _ := strings.Cut(strings.TrimPrefix(e.signer.Path(testImageHost+"/b.png"), imageproxy.PathPrefix), "/")
	for _, p := range []string{
		imageproxy.PathPrefix,
		imageproxy.PathPrefix + testImageHost + "/a.png",
		imageproxy.PathPrefix + "x/" + otherURL,
		imageproxy.PathPrefix + sig + "/" + otherURL,
		good + "/thumb",
	} {
		if w := e.get(p); w.Code != http.StatusNotFound {
			t.Errorf("%s: status %d, want 404", p, w.Code)
		}
	}

	// With no secret configured nothing is served, however it is signed.
	off := newExternalImageProxy(nil, e.bucket, fakeSigner{}, e.cache)
	off.client = e.proxy.client
	w := httptest.NewRecorder()
	off.ServeHTTP(w, httptest.NewRequest(http.MethodGet, good, nil))
	if w.Code != http.StatusNotFound {
		t.Errorf("no secret: status %d, want 404", w.Code)
	}
	if n := e.hits.Load(); n != 0 {
		t.Fatalf("fetched %d times, want 0", n)
	}
}

func TestExternalImageURLRules(t *testing.T) {
	e := newExtHarness(t, servePNG(t))
	for _, u := range []string{
		"http://images.example/a.png",
		"https://images.example:8443/a.png",
		"https://user:pw@images.example/a.png",
		"https:///a.png",
		"file:///etc/passwd",
		"/a.png",
	} {
		e.wantMiss(t, u)
	}
	if n := e.hits.Load(); n != 0 {
		t.Fatalf("fetched %d times, want 0", n)
	}
}

// internalURLs name addresses inside the network, directly or through DNS.
var internalURLs = []string{
	"https://127.0.0.1/",
	"https://localhost/",
	"https://[::1]/",
	"https://[::]/",
	"https://[::ffff:127.0.0.1]/",
	"https://10.0.0.1/",
	"https://169.254.169.254/latest/meta-data",
}

func TestExternalImageRefusesInternalHosts(t *testing.T) {
	for _, u := range internalURLs {
		e := newExtHarness(t, servePNG(t))
		e.wantMiss(t, u)
		if e.refused.Load() == 0 {
			t.Errorf("%s: failed for another reason than the address", u)
		}
	}
}

func TestExternalImageChecksEveryRedirect(t *testing.T) {
	// /hop?to=X redirects to X, so a bad target can sit behind a good one.
	redirector := func(target string) http.HandlerFunc {
		img := servePNG(t)
		return func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/first":
				http.Redirect(w, r, "/second", http.StatusFound)
			case "/second":
				http.Redirect(w, r, target, http.StatusTemporaryRedirect)
			default:
				img(w, r)
			}
		}
	}

	e := newExtHarness(t, redirector(testImageHost+"/a.png"))
	if w := e.get(e.signer.Path(testImageHost + "/first")); w.Code != http.StatusFound {
		t.Fatalf("redirects to an allowed host: status %d, want 302", w.Code)
	}

	for _, u := range internalURLs {
		e := newExtHarness(t, redirector(u))
		e.wantMiss(t, testImageHost+"/first")
		if e.hits.Load() != 2 || e.refused.Load() == 0 {
			t.Errorf("to %s: %d hops, %d refused; want 2 and the third refused", u, e.hits.Load(), e.refused.Load())
		}
	}
	for _, u := range []string{
		"http://images.example/a.png",
		"https://images.example:8443/a.png",
		"https://user:pw@images.example/a.png",
		"file:///etc/passwd",
	} {
		e := newExtHarness(t, redirector(u))
		e.wantMiss(t, testImageHost+"/first")
		if n := e.hits.Load(); n != 2 {
			t.Errorf("to %s: %d requests, want 2", u, n)
		}
	}
}

func TestExternalImageRedirectLimit(t *testing.T) {
	e := newExtHarness(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, r.URL.Path+"x", http.StatusFound)
	})
	e.wantMiss(t, testImageHost+"/")
	if n := e.hits.Load(); n != externalImageMaxRedirects+1 {
		t.Fatalf("%d requests, want %d", n, externalImageMaxRedirects+1)
	}
}

func TestExternalImageLimits(t *testing.T) {
	png := pngBytes(t)
	serve := func(ct string, body []byte) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) {
			w.Header()["Content-Type"] = []string{ct}
			w.Write(body)
		}
	}
	// The checks below fail for the reason they name: a good image passes.
	ok := newExtHarness(t, serve("image/png", png))
	ok.proxy.process = func(b []byte) ([]byte, error) { return imaging.SquareAvatar(b, externalImageSize) }
	if w := ok.get(ok.signer.Path(testImageHost + "/a.png")); w.Code != http.StatusFound {
		t.Fatalf("good image: status %d, want 302", w.Code)
	}

	big := append(pngBytes(t), make([]byte, externalImageMaxBytes)...)
	for name, h := range map[string]http.HandlerFunc{
		"too large": serve("image/png", big),
		"too large, no length": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "image/png")
			w.(http.Flusher).Flush()
			w.Write(big)
		},
		"svg":              serve("image/svg+xml", []byte(`<svg xmlns="http://www.w3.org/2000/svg"/>`)),
		"svg called png":   serve("image/png", []byte(`<svg xmlns="http://www.w3.org/2000/svg"/>`)),
		"html":             serve("text/html", png),
		"error page":       func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "no", http.StatusForbidden) },
		"not decodable":    serve("image/png", png[:20]),
		"too many pixels":  serve("image/png", pngOfSize(t, 4096, 8)),
		"stalls, then png": stall(serve("image/png", png)),
	} {
		t.Run(name, func(t *testing.T) {
			e := newExtHarness(t, h)
			e.proxy.process = func(b []byte) ([]byte, error) { return imaging.SquareAvatar(b, externalImageSize) }
			e.proxy.timeout = 200 * time.Millisecond
			e.wantMiss(t, testImageHost+"/a.png")

			// The failure is remembered, so readers don't each retry it.
			e.wantMiss(t, testImageHost+"/a.png")
			if n := e.hits.Load(); n != 1 {
				t.Errorf("fetched %d times, want 1", n)
			}
		})
	}
}

// stall answers only after the harness's timeout.
func stall(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
			h(w, r)
		}
	}
}

func TestExternalImageFetchBudget(t *testing.T) {
	e := newExtHarness(t, servePNG(t))
	e.proxy.limiter = rate.NewLimiter(0, 1)
	if w := e.get(e.signer.Path(testImageHost + "/a.png")); w.Code != http.StatusFound {
		t.Fatalf("status %d, want 302", w.Code)
	}
	second := e.signer.Path(testImageHost + "/b.png")
	if w := e.get(second); w.Code != http.StatusNotFound || e.hits.Load() != 1 {
		t.Fatalf("over budget: status %d, %d fetches; want 404, 1", w.Code, e.hits.Load())
	}
	// Not remembered as a failure: it loads once there is budget again.
	e.proxy.limiter = rate.NewLimiter(rate.Inf, 0)
	if w := e.get(second); w.Code != http.StatusFound {
		t.Fatalf("back in budget: status %d, want 302", w.Code)
	}
}
