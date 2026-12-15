package main

import "testing"

func TestValidateMediaPath(t *testing.T) {
	for _, ok := range []string{"/media/01M9SFKA4QEKTG3N2JNBC58VM3", "/media/abc123"} {
		if err := validateMediaPath("icon_url", ok); err != nil {
			t.Errorf("%q refused: %v", ok, err)
		}
	}
	for _, bad := range []string{
		"//evil.example/i",
		".evil.example/i",
		"https://evil.example/media/x",
		"/media/x/../../evil",
		"/media//evil.example",
		"/media/x?token=1",
		"/media/x@evil",
		"/media/",
		"/media/x/thumb",
		"media/x",
	} {
		if err := validateMediaPath("icon_url", bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}
