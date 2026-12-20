package main

import (
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/mezalabs/meza/internal/embed"
	"github.com/mezalabs/meza/internal/imaging"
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

type githubAvatarProxy struct {
	*imageProxy
	base string // upstream origin; githubAvatarBase outside tests
}

func newGitHubAvatarProxy(bucket imageBucket, signer imagePresigner, cache imageCache) *githubAvatarProxy {
	p := &githubAvatarProxy{base: githubAvatarBase}
	p.imageProxy = &imageProxy{
		name:     "github avatar",
		resolve:  p.resolve,
		client:   githubAvatarClient(),
		timeout:  githubAvatarFetchTimeout,
		maxBytes: githubAvatarMaxBytes,
		refetch:  true,
		fresh:    githubAvatarFresh,
		retry:    githubAvatarRetry,
		bucket:   bucket,
		signer:   signer,
		cache:    cache,
		process:  func(b []byte) ([]byte, error) { return imaging.SquareAvatar(b, githubAvatarSize) },
		limiter:  rate.NewLimiter(githubAvatarFetchesPerSecond, githubAvatarFetchBurst),
	}
	return p
}

func (p *githubAvatarProxy) resolve(path string) (proxiedImage, bool) {
	id, ok := parseGitHubUserID(strings.TrimPrefix(path, githubAvatarPrefix))
	if !ok {
		return proxiedImage{}, false
	}
	return proxiedImage{
		url:      githubAvatarURL(p.base, id),
		key:      githubAvatarKey(id),
		cacheKey: githubAvatarCacheKey(id),
	}, true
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
