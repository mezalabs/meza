package main

import "testing"

func TestDenial(t *testing.T) {
	good := `{"code":"unauthenticated","message":"authentication required"}`
	for _, c := range []struct {
		status int
		body   string
		ok     bool
	}{
		{401, good, true}, {429, good, false}, {503, good, false}, {200, good, false},
		{401, "bad json", false}, {401, `{"code":"permission_denied","message":"authentication required"}`, false},
		{401, `{"code":"unauthenticated"}`, false},
	} {
		if matches(c.status, []byte(c.body), 401, map[string]string{"code": "unauthenticated", "message": "authentication required"}) != c.ok {
			t.Fatal(c)
		}
	}
}
