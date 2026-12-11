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

	"github.com/mezalabs/meza/internal/embed"
	"github.com/mezalabs/meza/internal/imaging"
	"github.com/redis/go-redis/v9"
	"golang.org/x/sync/singleflight"
	"golang.org/x/time/rate"
)

// GitHub avatar proxy: GET /media/ext/github-avatar/{githubUserID}.
//
// GitHub webhook messages show the sender's avatar. Readers' clients must not
// fetch it from GitHub (that would tell GitHub who reads the channel, and
// when), so the media service fetches it once, re-encodes it to a small
// square WebP, keeps it in the bucket, and redirects readers to it like any
// other Meza media.
//
// Nothing about the upstream request comes from the client except a numeric
// user ID: the URL is always githubAvatarBase + "/u/{id}". The fetch uses the
// SSRF-safe client, follows no redirects, and takes at most
// githubAvatarFetchTimeout and githubAvatarMaxBytes. Any failure is a 404, and
// the client shows the author's initial instead.

const (
	githubAvatarPrefix = "/media/ext/github-avatar/"
	githubAvatarBase   = "https://avatars.githubusercontent.com"

	// GitHub user IDs are positive integers (about 2.5e8 today).
	githubAvatarMaxIDDigits = 12

	githubAvatarFetchTimeout = 3 * time.Second
	githubAvatarMaxBytes     = 512 << 10
	githubAvatarSize         = 96 // px, square; shown at 20–40 CSS px

	// An avatar is refetched after githubAvatarFresh. When a refetch fails
	// the stored copy is served for githubAvatarRetry before trying again;
	// an ID with no avatar is not retried for githubAvatarRetry either.
	githubAvatarFresh = 24 * time.Hour
	githubAvatarRetry = 1 * time.Hour

	// Upstream fetches across all users; cached avatars don't count.
	githubAvatarFetchesPerSecond = 5
	githubAvatarFetchBurst       = 20
)

const (
	avatarStateFresh = "ok"
	avatarStateMiss  = "miss"
)

var errAvatarRejected = errors.New("avatar rejected")

// avatarBucket is the part of the S3 client the proxy stores avatars with.
type avatarBucket interface {
	StatObject(ctx context.Context, key string) (int64, error)
	PutObject(ctx context.Context, key string, data []byte, contentType string) error
}

// avatarPresigner signs the redirect URL (the public S3 client).
type avatarPresigner interface {
	GeneratePresignedGET(ctx context.Context, key, filename string, expiry time.Duration, inline bool) (string, error)
}

// avatarCache remembers per ID whether the stored avatar is fresh, or that
// GitHub has none. "" means unknown.
type avatarCache interface {
	Get(ctx context.Context, key string) (string, error)
	Set(ctx context.Context, key, value string, ttl time.Duration) error
}

type githubAvatarProxy struct {
	base    string // upstream origin; githubAvatarBase outside tests
	client  *http.Client
	bucket  avatarBucket
	signer  avatarPresigner
	cache   avatarCache
	process func([]byte) ([]byte, error)
	limiter *rate.Limiter
	group   singleflight.Group
}

func newGitHubAvatarProxy(bucket avatarBucket, signer avatarPresigner, cache avatarCache) *githubAvatarProxy {
	return &githubAvatarProxy{
		base:    githubAvatarBase,
		client:  githubAvatarClient(),
		bucket:  bucket,
		signer:  signer,
		cache:   cache,
		process: func(b []byte) ([]byte, error) { return imaging.SquareAvatar(b, githubAvatarSize) },
		limiter: rate.NewLimiter(githubAvatarFetchesPerSecond, githubAvatarFetchBurst),
	}
}

// githubAvatarClient is the SSRF-safe client with a short timeout and no
// redirects: the one host it is ever pointed at serves avatars directly.
func githubAvatarClient() *http.Client {
	c := embed.NewSafeClient()
	c.Timeout = githubAvatarFetchTimeout
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return c
}

// parseGitHubUserID accepts only a canonical positive decimal ID.
func parseGitHubUserID(s string) (string, bool) {
	if s == "" || len(s) > githubAvatarMaxIDDigits || s[0] == '0' {
		return "", false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return "", false
		}
	}
	return s, true
}

// githubAvatarURL builds the only URL the proxy fetches.
func githubAvatarURL(base, id string) string {
	return fmt.Sprintf("%s/u/%s?s=%d&v=4", base, id, githubAvatarSize*2)
}

func githubAvatarKey(id string) string { return "ext/github-avatar/" + id + ".webp" }

func githubAvatarCacheKey(id string) string { return "meza:media:github-avatar:" + id }

func (p *githubAvatarProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	id, ok := parseGitHubUserID(strings.TrimPrefix(r.URL.Path, githubAvatarPrefix))
	if !ok {
		http.NotFound(w, r)
		return
	}
	if !p.ensure(r.Context(), id) {
		http.NotFound(w, r)
		return
	}
	u, err := p.signer.GeneratePresignedGET(r.Context(), githubAvatarKey(id), "avatar.webp", downloadExpiry, true)
	if err != nil {
		slog.Error("github avatar: presign", "err", err, "id", id)
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "private, max-age=600")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.Redirect(w, r, u, http.StatusFound)
}

// ensure reports whether a copy of the avatar is stored, fetching it when the
// stored one is missing or stale.
func (p *githubAvatarProxy) ensure(ctx context.Context, id string) bool {
	switch state, err := p.cache.Get(ctx, githubAvatarCacheKey(id)); {
	case err != nil:
		slog.Warn("github avatar: cache get", "err", err)
	case state == avatarStateFresh:
		return true
	case state == avatarStateMiss:
		return false
	}
	// One fetch per ID at a time, detached from any one reader's request.
	v, _, _ := p.group.Do(id, func() (any, error) {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*githubAvatarFetchTimeout)
		defer cancel()
		return p.refresh(ctx, id), nil
	})
	return v.(bool)
}

func (p *githubAvatarProxy) refresh(ctx context.Context, id string) bool {
	key := githubAvatarKey(id)
	_, statErr := p.bucket.StatObject(ctx, key)
	stored := statErr == nil

	// Over budget: serve what we have, and try again on a later request.
	if !p.limiter.Allow() {
		return stored
	}

	img, err := p.fetch(ctx, id)
	if err == nil {
		img, err = p.process(img)
		if err != nil {
			err = fmt.Errorf("%w: %v", errAvatarRejected, err)
		}
	}
	if err == nil {
		err = p.bucket.PutObject(ctx, key, img, "image/webp")
		if err == nil {
			p.setState(ctx, id, avatarStateFresh, githubAvatarFresh)
			return true
		}
		slog.Error("github avatar: store", "err", err, "id", id)
		return stored
	}

	slog.Info("github avatar: fetch failed", "err", err, "id", id)
	if stored {
		p.setState(ctx, id, avatarStateFresh, githubAvatarRetry)
		return true
	}
	p.setState(ctx, id, avatarStateMiss, githubAvatarRetry)
	return false
}

func (p *githubAvatarProxy) setState(ctx context.Context, id, state string, ttl time.Duration) {
	if err := p.cache.Set(ctx, githubAvatarCacheKey(id), state, ttl); err != nil {
		slog.Warn("github avatar: cache set", "err", err)
	}
}

// fetch downloads the avatar, enforcing the size cap and an image type
// allowlist on both the declared and the sniffed content type.
func (p *githubAvatarProxy) fetch(ctx context.Context, id string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, githubAvatarFetchTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, githubAvatarURL(p.base, id), nil)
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
		return nil, fmt.Errorf("%w: HTTP %d", errAvatarRejected, resp.StatusCode)
	}
	if resp.ContentLength > githubAvatarMaxBytes {
		return nil, fmt.Errorf("%w: %d bytes", errAvatarRejected, resp.ContentLength)
	}
	if !allowedAvatarType(resp.Header.Get("Content-Type")) {
		return nil, fmt.Errorf("%w: declared type %q", errAvatarRejected, resp.Header.Get("Content-Type"))
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, githubAvatarMaxBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > githubAvatarMaxBytes {
		return nil, fmt.Errorf("%w: over %d bytes", errAvatarRejected, githubAvatarMaxBytes)
	}
	if sniffed := http.DetectContentType(data); !allowedAvatarType(sniffed) {
		return nil, fmt.Errorf("%w: sniffed type %q", errAvatarRejected, sniffed)
	}
	return data, nil
}

func allowedAvatarType(ct string) bool {
	ct, _, _ = strings.Cut(ct, ";")
	switch strings.ToLower(strings.TrimSpace(ct)) {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return true
	}
	return false
}

// redisAvatarCache adapts go-redis to avatarCache.
type redisAvatarCache struct{ c *redis.Client }

func (r redisAvatarCache) Get(ctx context.Context, key string) (string, error) {
	v, err := r.c.Get(ctx, key).Result()
	if errors.Is(err, redis.Nil) {
		return "", nil
	}
	return v, err
}

func (r redisAvatarCache) Set(ctx context.Context, key, value string, ttl time.Duration) error {
	return r.c.Set(ctx, key, value, ttl).Err()
}
