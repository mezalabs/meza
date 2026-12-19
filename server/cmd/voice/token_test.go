package main

import (
	"crypto/rand"
	"slices"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	lkauth "github.com/livekit/protocol/auth"
)

// Verify the signed wire claims consumed by LiveKit, not just a decoded payload.
func TestVoiceTokenContract(t *testing.T) {
	const issuer, user, room = "test-issuer", "user-1", "voice-room"
	secret := make([]byte, 32)
	rand.Read(secret)
	s := &voiceService{lkKey: issuer, lkSecret: string(secret)}

	for _, tc := range []struct {
		name     string
		issue    func() (string, error)
		identity string
		ttl      time.Duration
		preview  bool
		sources  []string
	}{
		{"join", func() (string, error) { return s.newLiveKitToken(user, room, false, false) }, user, 2 * time.Hour, false, []string{"microphone"}},
		{"soundboard", func() (string, error) { return s.newLiveKitToken(user, room, false, true) }, user, 2 * time.Hour, false, []string{"microphone", "unknown"}},
		{"screen-share", func() (string, error) { return s.newLiveKitToken(user, room, true, true) }, user, 2 * time.Hour, false, []string{"microphone", "unknown", "screen_share", "screen_share_audio"}},
		{"preview", func() (string, error) { return s.newPreviewToken(user, room) }, "preview:" + user, time.Minute, true, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			start := time.Now().Truncate(time.Second)
			raw, err := tc.issue()
			if err != nil {
				t.Fatalf("issue token: %v", err)
			}
			end := time.Now().Truncate(time.Second)
			var claims struct {
				jwt.RegisteredClaims
				Video *lkauth.VideoGrant `json:"video"`
			}
			_, err = jwt.ParseWithClaims(raw, &claims, func(*jwt.Token) (any, error) { return secret, nil },
				jwt.WithValidMethods([]string{"HS256"}), jwt.WithIssuer(issuer), jwt.WithSubject(tc.identity), jwt.WithExpirationRequired())
			if err != nil {
				t.Fatalf("verify token: %v", err)
			}
			if claims.NotBefore == nil || claims.NotBefore.Before(start) || claims.NotBefore.After(end) ||
				claims.ExpiresAt.Before(start.Add(tc.ttl)) || claims.ExpiresAt.After(end.Add(tc.ttl)) {
				t.Fatalf("unexpected token validity window")
			}
			g := claims.Video
			if g == nil || !g.RoomJoin || g.Room != room || g.Hidden != tc.preview || g.GetCanPublish() == tc.preview ||
				!g.GetCanSubscribe() || !slices.Equal(g.CanPublishSources, tc.sources) {
				t.Fatal("unexpected room or track permissions")
			}
		})
	}
}
