package auth

import (
	"context"
	"crypto/ed25519"
	"errors"
	"net/http"
	"strings"
)

// HTTPAuthOption configures the RequireHTTPAuth middleware.
type HTTPAuthOption func(*httpAuthConfig)

type httpAuthConfig struct {
	tokenBlocklist *TokenBlocklist
	mediaTokens    bool
}

// WithHTTPMediaTokens also accepts media tokens (GenerateMediaToken). Only the
// media service's routes should enable it.
func WithHTTPMediaTokens() HTTPAuthOption {
	return func(cfg *httpAuthConfig) {
		cfg.mediaTokens = true
	}
}

// WithHTTPTokenBlocklist enables device revocation checking on HTTP endpoints.
func WithHTTPTokenBlocklist(blocklist *TokenBlocklist) HTTPAuthOption {
	return func(cfg *httpAuthConfig) {
		cfg.tokenBlocklist = blocklist
	}
}

// RequireHTTPAuth returns an HTTP middleware that validates a JWT from the
// Authorization header ("Bearer <token>") or a "token" query parameter. On
// success it injects the user ID and device ID into the request context
// (retrievable via UserIDFromContext / DeviceIDFromContext). On failure it
// responds with 401 Unauthorized, or 503 if the device blocklist can't be read.
func RequireHTTPAuth(ed25519PubKey ed25519.PublicKey, opts ...HTTPAuthOption) func(http.Handler) http.Handler {
	var cfg httpAuthConfig
	for _, o := range opts {
		o(&cfg)
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			token := extractBearerToken(r)
			if token == "" {
				http.Error(w, "authentication required", http.StatusUnauthorized)
				return
			}

			claims, err := ValidateTokenEd25519(token, ed25519PubKey)
			if err != nil && cfg.mediaTokens {
				claims, err = ValidateMediaToken(token, ed25519PubKey)
			}
			if err != nil {
				http.Error(w, "invalid token", http.StatusUnauthorized)
				return
			}
			if claims.IsRefresh {
				http.Error(w, "refresh token cannot be used for authentication", http.StatusUnauthorized)
				return
			}

			// Check if the device has been revoked.
			if cfg.tokenBlocklist != nil && claims.DeviceID != "" {
				if err := cfg.tokenBlocklist.CheckDevice(r.Context(), claims.DeviceID); err != nil {
					status := http.StatusServiceUnavailable
					if errors.Is(err, ErrDeviceRevoked) {
						status = http.StatusUnauthorized
					}
					http.Error(w, err.Error(), status)
					return
				}
			}

			ctx := r.Context()
			ctx = context.WithValue(ctx, userIDKey, claims.UserID)
			ctx = context.WithValue(ctx, deviceIDKey, claims.DeviceID)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// extractBearerToken returns the JWT from the Authorization header or a "token"
// query parameter (checked in that order). The query parameter is necessary for
// browser-initiated requests like <img src> and <video><source src> which
// cannot set custom headers.
func extractBearerToken(r *http.Request) string {
	if h := r.Header.Get("Authorization"); h != "" {
		return strings.TrimPrefix(h, "Bearer ")
	}
	if t := r.URL.Query().Get("token"); t != "" {
		return t
	}
	return ""
}
