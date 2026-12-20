package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
	"golang.org/x/sync/singleflight"
	"golang.org/x/time/rate"
)

const (
	imageStateFresh = "ok"
	imageStateMiss  = "miss"
)

var errImageRejected = errors.New("image rejected")

// imageBucket is the part of the S3 client the proxy stores images with.
type imageBucket interface {
	StatObject(ctx context.Context, key string) (int64, error)
	PutObject(ctx context.Context, key string, data []byte, contentType string) error
}

// imagePresigner signs the redirect URL (the public S3 client).
type imagePresigner interface {
	GeneratePresignedGET(ctx context.Context, key, filename string, expiry time.Duration, inline bool) (string, error)
}

// imageCache remembers per image whether the stored copy is fresh, or that
// there is none to be had. "" means unknown.
type imageCache interface {
	Get(ctx context.Context, key string) (string, error)
	Set(ctx context.Context, key, value string, ttl time.Duration) error
}

// proxiedImage is one image the proxy may serve.
type proxiedImage struct {
	url      string // upstream
	key      string // in the bucket
	cacheKey string
}

// imageProxy serves images from outside Meza. It fetches each one once,
// re-encodes it, keeps it in the bucket, and redirects readers there, so their
// clients never contact the image's host. Any failure is a 404, for which the
// client shows an initial.
//
// What may be fetched is up to resolve: GitHub avatars by user ID
// (github_avatar.go), other URLs by signature (external_image.go).
type imageProxy struct {
	name    string // for logs
	resolve func(path string) (proxiedImage, bool)

	client   *http.Client
	timeout  time.Duration // for one whole fetch
	maxBytes int64

	// refetch replaces the stored copy once it is older than fresh. When that
	// fails the stored copy is served for retry before trying again; an image
	// that can't be had is not retried for retry either.
	refetch      bool
	fresh, retry time.Duration

	bucket  imageBucket
	signer  imagePresigner
	cache   imageCache
	process func([]byte) ([]byte, error)
	limiter *rate.Limiter
	group   singleflight.Group
}

func (p *imageProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	img, ok := p.resolve(r.URL.Path)
	if !ok || !p.ensure(r.Context(), img) {
		http.NotFound(w, r)
		return
	}
	u, err := p.signer.GeneratePresignedGET(r.Context(), img.key, "avatar.webp", downloadExpiry, true)
	if err != nil {
		slog.Error(p.name+": presign", "err", err, "key", img.key)
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "private, max-age=600")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.Redirect(w, r, u, http.StatusFound)
}

// ensure reports whether a copy of the image is stored, fetching it when the
// stored one is missing or stale.
func (p *imageProxy) ensure(ctx context.Context, img proxiedImage) bool {
	switch state, err := p.cache.Get(ctx, img.cacheKey); {
	case err != nil:
		slog.Warn(p.name+": cache get", "err", err)
	case state == imageStateFresh:
		return true
	case state == imageStateMiss:
		return false
	}
	// One fetch per image at a time, detached from any one reader's request.
	v, _, _ := p.group.Do(img.key, func() (any, error) {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*p.timeout)
		defer cancel()
		return p.refresh(ctx, img), nil
	})
	return v.(bool)
}

func (p *imageProxy) refresh(ctx context.Context, img proxiedImage) bool {
	_, statErr := p.bucket.StatObject(ctx, img.key)
	stored := statErr == nil
	if stored && !p.refetch {
		p.setState(ctx, img, imageStateFresh, p.fresh)
		return true
	}

	// Over budget: serve what we have, and try again on a later request.
	if !p.limiter.Allow() {
		return stored
	}

	data, err := p.fetch(ctx, img.url)
	if err == nil {
		data, err = p.process(data)
		if err != nil {
			err = fmt.Errorf("%w: %v", errImageRejected, err)
		}
	}
	if err == nil {
		err = p.bucket.PutObject(ctx, img.key, data, "image/webp")
		if err == nil {
			p.setState(ctx, img, imageStateFresh, p.fresh)
			return true
		}
		slog.Error(p.name+": store", "err", err, "key", img.key)
		return stored
	}

	slog.Info(p.name+": fetch failed", "err", err, "key", img.key)
	if stored {
		p.setState(ctx, img, imageStateFresh, p.retry)
		return true
	}
	p.setState(ctx, img, imageStateMiss, p.retry)
	return false
}

func (p *imageProxy) setState(ctx context.Context, img proxiedImage, state string, ttl time.Duration) {
	if err := p.cache.Set(ctx, img.cacheKey, state, ttl); err != nil {
		slog.Warn(p.name+": cache set", "err", err)
	}
}

// fetch downloads an image, enforcing the size cap and an image type
// allowlist on both the declared and the sniffed content type.
func (p *imageProxy) fetch(ctx context.Context, url string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "MezaBot/1.0")
	req.Header.Set("Accept", "image/png, image/jpeg, image/gif, image/webp")

	resp, err := p.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%w: HTTP %d", errImageRejected, resp.StatusCode)
	}
	if resp.ContentLength > p.maxBytes {
		return nil, fmt.Errorf("%w: %d bytes", errImageRejected, resp.ContentLength)
	}
	if !allowedImageType(resp.Header.Get("Content-Type")) {
		return nil, fmt.Errorf("%w: declared type %q", errImageRejected, resp.Header.Get("Content-Type"))
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, p.maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > p.maxBytes {
		return nil, fmt.Errorf("%w: over %d bytes", errImageRejected, p.maxBytes)
	}
	if sniffed := http.DetectContentType(data); !allowedImageType(sniffed) {
		return nil, fmt.Errorf("%w: sniffed type %q", errImageRejected, sniffed)
	}
	return data, nil
}

func allowedImageType(ct string) bool {
	ct, _, _ = strings.Cut(ct, ";")
	switch strings.ToLower(strings.TrimSpace(ct)) {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return true
	}
	return false
}

// redisImageCache adapts go-redis to imageCache.
type redisImageCache struct{ c *redis.Client }

func (r redisImageCache) Get(ctx context.Context, key string) (string, error) {
	v, err := r.c.Get(ctx, key).Result()
	if errors.Is(err, redis.Nil) {
		return "", nil
	}
	return v, err
}

func (r redisImageCache) Set(ctx context.Context, key, value string, ttl time.Duration) error {
	return r.c.Set(ctx, key, value, ttl).Err()
}
