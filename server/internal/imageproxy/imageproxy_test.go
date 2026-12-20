package imageproxy

import (
	"strings"
	"testing"
)

const testSecret = "0123456789abcdef0123456789abcdef"

func mustSigner(t *testing.T, secret string) *Signer {
	t.Helper()
	s, err := NewSigner(secret)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestNewSigner(t *testing.T) {
	if s, err := NewSigner(""); s != nil || err != nil {
		t.Errorf("empty secret: %v, %v; want nil, nil", s, err)
	}
	if _, err := NewSigner(testSecret[:MinSecretLen-1]); err == nil {
		t.Error("short secret accepted")
	}
}

func TestSignAndVerify(t *testing.T) {
	s := mustSigner(t, testSecret)
	for _, u := range []string{
		"https://example.com/a.png",
		"https://example.com/a.png?x=1&y=/../#f",
		"https://example.com/ünï/🙂.png",
		"https://example.com/" + strings.Repeat("a", MaxURLLen-len("https://example.com/")),
	} {
		p := s.Path(u)
		if strings.ContainsAny(strings.TrimPrefix(p, PathPrefix), "?#%+=.") {
			t.Errorf("path needs escaping: %s", p)
		}
		if got, ok := s.Verify(p); !ok || got != u {
			t.Errorf("Verify(Path(%q)) = %q, %v", u, got, ok)
		}
	}
	for _, u := range []string{"", "https://example.com/" + strings.Repeat("a", MaxURLLen)} {
		if p := s.Path(u); p != "" {
			t.Errorf("signed a %d-byte URL", len(u))
		}
	}
}

func TestVerifyRefuses(t *testing.T) {
	s := mustSigner(t, testSecret)
	good := s.Path("https://example.com/a.png")
	sig, enc, _ := strings.Cut(strings.TrimPrefix(good, PathPrefix), "/")
	otherURL := encoding.EncodeToString([]byte("https://example.com/b.png"))
	flipped := "A" + sig[1:]
	if sig[0] == 'A' {
		flipped = "B" + sig[1:]
	}

	for name, p := range map[string]string{
		"no prefix":             sig + "/" + enc,
		"other prefix":          "/media/ext/github-avatar/" + sig + "/" + enc,
		"no signature":          PathPrefix + "/" + enc,
		"no URL":                PathPrefix + sig + "/",
		"signature only":        PathPrefix + sig,
		"changed signature":     PathPrefix + flipped + "/" + enc,
		"truncated signature":   PathPrefix + sig[:20] + "/" + enc,
		"another URL":           PathPrefix + sig + "/" + otherURL,
		"raw URL":               PathPrefix + sig + "/https://example.com/a.png",
		"padded":                good + "=",
		"trailing path":         good + "/x",
		"line break":            good + "\n",
		"too long":              PathPrefix + sig + "/" + strings.Repeat("A", encoding.EncodedLen(MaxURLLen)+4),
		"signed by another key": mustSigner(t, strings.ToUpper(testSecret)).Path("https://example.com/a.png"),
	} {
		if u, ok := s.Verify(p); ok {
			t.Errorf("%s: verified as %q", name, u)
		}
	}
}

func TestNilSigner(t *testing.T) {
	var s *Signer
	if p := s.Path("https://example.com/a.png"); p != "" {
		t.Errorf("nil signer signed %q", p)
	}
	if _, ok := s.Verify(mustSigner(t, testSecret).Path("https://example.com/a.png")); ok {
		t.Error("nil signer verified")
	}
}
