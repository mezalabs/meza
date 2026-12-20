// Package imageproxy signs and verifies the URLs under which the media
// service serves images from outside Meza.
//
// The chat service signs the image URLs a webhook sends; the media service
// fetches only URLs that carry a valid signature, so it can't be used as an
// open proxy. Both hold the same secret (MEZA_IMAGE_PROXY_SECRET).
package imageproxy

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"strings"
)

const (
	// PathPrefix is followed by "{signature}/{url}", both unpadded base64url.
	PathPrefix = "/media/ext/image/"

	// MinSecretLen is the shortest secret NewSigner accepts, in bytes.
	MinSecretLen = 32

	// MaxURLLen is the longest URL that is signed or verified.
	MaxURLLen = 2048
)

// signContext separates these signatures from any other use of the secret.
const signContext = "meza external image v1\n"

// Strict refuses non-zero trailing bits, so each URL has one spelling.
var encoding = base64.RawURLEncoding.Strict()

// Signer signs and verifies external image URLs. A nil Signer signs and
// verifies nothing.
type Signer struct{ secret []byte }

// NewSigner returns a Signer for the secret, or nil when it is empty.
func NewSigner(secret string) (*Signer, error) {
	if secret == "" {
		return nil, nil
	}
	if len(secret) < MinSecretLen {
		return nil, fmt.Errorf("image proxy secret must be at least %d characters", MinSecretLen)
	}
	return &Signer{secret: []byte(secret)}, nil
}

func (s *Signer) sum(rawURL string) []byte {
	mac := hmac.New(sha256.New, s.secret)
	mac.Write([]byte(signContext))
	mac.Write([]byte(rawURL))
	return mac.Sum(nil)
}

// Path returns the path that serves rawURL through the media service, or ""
// when it can't be signed.
func (s *Signer) Path(rawURL string) string {
	if s == nil || rawURL == "" || len(rawURL) > MaxURLLen {
		return ""
	}
	return PathPrefix + encoding.EncodeToString(s.sum(rawURL)) + "/" + encoding.EncodeToString([]byte(rawURL))
}

// Verify returns the URL a path made by Path stands for. It reports false
// for anything that wasn't signed with this secret.
func (s *Signer) Verify(path string) (string, bool) {
	rest, ok := strings.CutPrefix(path, PathPrefix)
	if s == nil || !ok {
		return "", false
	}
	encSig, encURL, ok := strings.Cut(rest, "/")
	if !ok || len(encURL) > encoding.EncodedLen(MaxURLLen) {
		return "", false
	}
	// The decoder skips line breaks; a signed path never has any.
	if strings.ContainsAny(rest, "\r\n") {
		return "", false
	}
	sig, err := encoding.DecodeString(encSig)
	if err != nil {
		return "", false
	}
	rawURL, err := encoding.DecodeString(encURL)
	if err != nil || len(rawURL) == 0 {
		return "", false
	}
	if !hmac.Equal(sig, s.sum(string(rawURL))) {
		return "", false
	}
	return string(rawURL), true
}
