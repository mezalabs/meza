package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"time"

	"github.com/mezalabs/meza/internal/embed"
	"github.com/mezalabs/meza/internal/imageproxy"
	"github.com/mezalabs/meza/internal/imaging"
	"golang.org/x/time/rate"
)

// External image proxy: GET /media/ext/image/{signature}/{url}.
//
// Webhook senders set avatars and embed author icons on any https host. The
// chat service signs those URLs (internal/imageproxy), and only signed URLs
// are fetched here, so this is not an open proxy.
//
// The signature says where a URL came from, not that it is safe: anyone with a
// webhook can have any URL signed. So each request, redirects included, goes
// through the SSRF-safe client and must be plain https, and the result is
// size-capped, type-checked and re-encoded.
//
// An image is fetched once and then kept. Refetching would tell its host, day
// by day, that the message is still being read; a sender whose image changes
// uses a new URL.

const (
	externalImageFetchTimeout = 5 * time.Second // redirects and body included
	externalImageMaxBytes     = 2 << 20
	externalImageMaxRedirects = 3
	externalImageSize         = 96 // px, square; shown at 20–40 CSS px

	// How long Redis answers for the bucket, and how long a failed URL is
	// left alone.
	externalImageFresh = 24 * time.Hour
	externalImageRetry = 1 * time.Hour

	// Upstream fetches across all webhooks; stored images don't count. Above
	// what one webhook can ask for (30 messages a minute, 11 images each).
	externalImageFetchesPerSecond = 10
	externalImageFetchBurst       = 40
)

func newExternalImageProxy(verifier *imageproxy.Signer, bucket imageBucket, signer imagePresigner, cache imageCache) *imageProxy {
	return &imageProxy{
		name: "external image",
		resolve: func(path string) (proxiedImage, bool) {
			raw, ok := verifier.Verify(path)
			if !ok {
				return proxiedImage{}, false
			}
			u, err := url.Parse(raw)
			if err != nil || checkExternalImageURL(u) != nil {
				return proxiedImage{}, false
			}
			sum := sha256.Sum256([]byte(raw))
			id := hex.EncodeToString(sum[:])
			return proxiedImage{
				url:      raw,
				key:      "ext/image/" + id + ".webp",
				cacheKey: "meza:media:ext-image:" + id,
			}, true
		},
		client:   externalImageClient(),
		timeout:  externalImageFetchTimeout,
		maxBytes: externalImageMaxBytes,
		fresh:    externalImageFresh,
		retry:    externalImageRetry,
		bucket:   bucket,
		signer:   signer,
		cache:    cache,
		process:  func(b []byte) ([]byte, error) { return imaging.SquareAvatar(b, externalImageSize) },
		limiter:  rate.NewLimiter(externalImageFetchesPerSecond, externalImageFetchBurst),
	}
}

// externalImageClient is the SSRF-safe client, which refuses internal
// addresses on every connection, with the URL rules applied to every redirect.
func externalImageClient() *http.Client {
	c := embed.NewSafeClient()
	c.Timeout = externalImageFetchTimeout
	c.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) > externalImageMaxRedirects {
			return errors.New("too many redirects")
		}
		if err := checkExternalImageURL(req.URL); err != nil {
			return fmt.Errorf("redirect refused: %w", err)
		}
		return nil
	}
	return c
}

// checkExternalImageURL accepts https on the standard port, with no userinfo.
func checkExternalImageURL(u *url.URL) error {
	if u.Scheme != "https" {
		return fmt.Errorf("scheme %q", u.Scheme)
	}
	if u.Hostname() == "" {
		return errors.New("no host")
	}
	if port := u.Port(); port != "" && port != "443" {
		return fmt.Errorf("port %s", port)
	}
	if u.User != nil {
		return errors.New("userinfo")
	}
	return nil
}
