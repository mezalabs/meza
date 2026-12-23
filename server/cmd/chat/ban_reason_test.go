package main

import (
	"strings"
	"testing"
	"unicode/utf8"

	"connectrpc.com/connect"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
)

// A ban needs no reason, and a long one is cut to the 512 characters bans
// keep, for members and for pre-emptive bans alike.
func TestBanReasonIsOptionalAndCapped(t *testing.T) {
	w := newAccessWorld(t)
	long := strings.Repeat("é", 600)
	for _, tc := range []struct {
		user   string // "stranger" isn't a member: a pre-emptive ban
		reason *string
	}{
		{"member", nil},
		{"other", new(string)},
		{"stranger", &long},
	} {
		_, err := w.svc.BanMember(w.as("owner"), connect.NewRequest(&v1.BanMemberRequest{ServerId: w.serverID, UserId: w.users[tc.user], Reason: tc.reason}))
		w.must("BanMember "+tc.user, err)
	}

	bans, err := w.svc.ListBans(w.as("owner"), connect.NewRequest(&v1.ListBansRequest{ServerId: w.serverID}))
	w.must("ListBans", err)
	reasons := make(map[string]string)
	for _, b := range bans.Msg.Bans {
		reasons[b.UserId] = b.Reason
	}
	for _, n := range []string{"member", "other"} {
		if got, ok := reasons[w.users[n]]; !ok || got != "" {
			t.Errorf("%s's ban: listed=%v reason=%q, want listed with no reason", n, ok, got)
		}
	}
	if got := reasons[w.users["stranger"]]; utf8.RuneCountInString(got) != 512 || !strings.HasPrefix(long, got) {
		t.Errorf("long reason kept %d characters, want the first 512", utf8.RuneCountInString(got))
	}
}
