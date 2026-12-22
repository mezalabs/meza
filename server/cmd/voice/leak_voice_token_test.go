package main

import (
	"crypto/rand"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// TestLeak_VoiceTokenOutlivesAccess: a LiveKit join token is the only thing
// LiveKit checks. Nothing evicts a participant or revokes a token when a
// member is kicked, banned, or loses access to the channel, so the token must
// be short-lived: a user removed from a channel must not be able to (re)join
// its room, and hear it, for two hours afterwards.
func TestLeak_VoiceTokenOutlivesAccess(t *testing.T) {
	secret := make([]byte, 32)
	rand.Read(secret)
	s := &voiceService{lkKey: "k", lkSecret: string(secret)}
	raw, err := s.newLiveKitToken("user-1", roomName("chan-1"), false, false)
	if err != nil {
		t.Fatal(err)
	}
	var claims jwt.RegisteredClaims
	if _, err := jwt.ParseWithClaims(raw, &claims, func(*jwt.Token) (any, error) { return secret, nil }); err != nil {
		t.Fatal(err)
	}
	if ttl := time.Until(claims.ExpiresAt.Time); ttl > 10*time.Minute {
		t.Fatalf("join token valid for %s after issue; a kicked/banned user can rejoin the room until then", ttl.Round(time.Minute))
	}
}
