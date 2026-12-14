package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/golang-jwt/jwt/v5"
)

func TestMediaTokenStableWithinWindow(t *testing.T) {
	keys := generateTestKeys(t)
	start := time.Date(2026, 12, 13, 6, 0, 0, 0, time.UTC)

	a, expA, err := GenerateMediaToken("u1", "d1", keys, "https://meza.example", start.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	b, expB, err := GenerateMediaToken("u1", "d1", keys, "https://meza.example", start.Add(MediaTokenWindow-time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if a != b || !expA.Equal(expB) {
		t.Fatalf("tokens in one window differ:\n%s\n%s", a, b)
	}
	if want := start.Add(MediaTokenLifetime); !expA.Equal(want) {
		t.Errorf("expiry = %v, want %v", expA, want)
	}

	next, _, err := GenerateMediaToken("u1", "d1", keys, "https://meza.example", start.Add(MediaTokenWindow))
	if err != nil {
		t.Fatal(err)
	}
	if next == a {
		t.Error("the next window returned the same token")
	}
	other, _, err := GenerateMediaToken("u1", "d2", keys, "https://meza.example", start.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if other == a {
		t.Error("another device got the same token")
	}
}

func TestMediaTokenRoundTrip(t *testing.T) {
	keys := generateTestKeys(t)
	tok, _, err := GenerateMediaToken("u1", "d1", keys, "https://meza.example", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	claims, err := ValidateMediaToken(tok, keys.PublicKey)
	if err != nil {
		t.Fatalf("ValidateMediaToken: %v", err)
	}
	if claims.UserID != "u1" || claims.DeviceID != "d1" {
		t.Errorf("claims = %+v", claims)
	}
}

func TestMediaTokenIsNotAnAccessToken(t *testing.T) {
	keys := generateTestKeys(t)
	tok, _, err := GenerateMediaToken("u1", "d1", keys, "", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ValidateTokenEd25519(tok, keys.PublicKey); err == nil {
		t.Fatal("ValidateTokenEd25519 accepted a media token")
	}

	// And the Connect interceptor every RPC service uses refuses it.
	handler := NewConnectInterceptor(keys.PublicKey)(func(ctx context.Context, req connect.AnyRequest) (connect.AnyResponse, error) {
		t.Error("RPC handler reached with a media token")
		return nil, nil
	})
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+tok)
	if _, err := handler(context.Background(), &fakeRequest{headers: headers}); connect.CodeOf(err) != connect.CodeUnauthenticated {
		t.Errorf("interceptor error = %v, want Unauthenticated", err)
	}
}

func TestValidateMediaTokenRefusesOtherTokens(t *testing.T) {
	keys := generateTestKeys(t)
	access, refresh, err := GenerateTokenPairEd25519("u1", "d1", keys, "", false)
	if err != nil {
		t.Fatal(err)
	}
	assertion, err := GenerateFederationAssertion("u1", "", "", keys, "https://a", "https://b")
	if err != nil {
		t.Fatal(err)
	}
	for name, tok := range map[string]string{"access": access, "refresh": refresh, "federation": assertion} {
		if _, err := ValidateMediaToken(tok, keys.PublicKey); err == nil {
			t.Errorf("ValidateMediaToken accepted a %s token", name)
		}
	}

	expired, _, err := GenerateMediaToken("u1", "d1", keys, "", time.Now().Add(-MediaTokenLifetime-MediaTokenWindow))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ValidateMediaToken(expired, keys.PublicKey); err == nil {
		t.Error("ValidateMediaToken accepted an expired token")
	}

	otherKeys := generateTestKeys(t)
	forged, _, err := GenerateMediaToken("u1", "d1", otherKeys, "", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ValidateMediaToken(forged, keys.PublicKey); err == nil {
		t.Error("ValidateMediaToken accepted a token signed with another key")
	}
}

func TestHTTPAuthMediaTokens(t *testing.T) {
	keys := generateTestKeys(t)
	media, _, err := GenerateMediaToken("u1", "d1", keys, "", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	access, refresh, err := GenerateTokenPairEd25519("u1", "d1", keys, "", false)
	if err != nil {
		t.Fatal(err)
	}

	serve := func(opts []HTTPAuthOption, query string) (int, string) {
		var gotUser string
		h := RequireHTTPAuth(keys.PublicKey, opts...)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotUser, _ = UserIDFromContext(r.Context())
		}))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/media/x?token="+query, nil))
		return rec.Code, gotUser
	}

	if code, user := serve([]HTTPAuthOption{WithHTTPMediaTokens()}, media); code != http.StatusOK || user != "u1" {
		t.Errorf("media token with WithHTTPMediaTokens: %d %q", code, user)
	}
	if code, _ := serve(nil, media); code != http.StatusUnauthorized {
		t.Errorf("media token without WithHTTPMediaTokens: %d, want 401", code)
	}
	if code, user := serve([]HTTPAuthOption{WithHTTPMediaTokens()}, access); code != http.StatusOK || user != "u1" {
		t.Errorf("access token still accepted: %d %q", code, user)
	}
	if code, _ := serve([]HTTPAuthOption{WithHTTPMediaTokens()}, refresh); code != http.StatusUnauthorized {
		t.Errorf("refresh token: %d, want 401", code)
	}
}

func TestMediaTokenNeedsDevice(t *testing.T) {
	keys := generateTestKeys(t)
	if _, _, err := GenerateMediaToken("u1", "", keys, "", time.Now()); err == nil {
		t.Error("GenerateMediaToken issued a token without a device")
	}
	// Signed by the right key but without a device: refused.
	claims := jwt.MapClaims{"sub": "u1", "purpose": "media", "exp": time.Now().Add(time.Hour).Unix()}
	tok, err := jwt.NewWithClaims(jwt.SigningMethodEdDSA, claims).SignedString(keys.PrivateKey)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ValidateMediaToken(tok, keys.PublicKey); err == nil {
		t.Error("ValidateMediaToken accepted a token without a device")
	}
}

func TestRevocationOutlivesEveryToken(t *testing.T) {
	if RevocationTTL < AccessTokenExpiry || RevocationTTL < MediaTokenLifetime {
		t.Fatalf("RevocationTTL %v is shorter than a token's life", RevocationTTL)
	}
}
