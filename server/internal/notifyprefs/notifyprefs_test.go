package notifyprefs

import (
	"testing"
	"time"

	"github.com/mezalabs/meza/internal/models"
)

var now = time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)

func level(l string) *models.NotificationPreference {
	return &models.NotificationPreference{Level: l, MobilePush: true}
}

func mutedUntil(t *time.Time) *models.NotificationPreference {
	return &models.NotificationPreference{Muted: true, MuteEndsAt: t, MobilePush: true}
}

func at(d time.Duration) *time.Time {
	t := now.Add(d)
	return &t
}

func TestResolve_LevelPrecedence(t *testing.T) {
	cases := []struct {
		name string
		s    Scoped
		want string
	}{
		{"nothing set defaults to all", Scoped{}, models.NotifyLevelAll},
		{"global only", Scoped{Global: level("nothing")}, "nothing"},
		{"server beats global", Scoped{Global: level("nothing"), Server: level("mentions_only")}, "mentions_only"},
		{"category beats server", Scoped{Server: level("nothing"), Category: level("all")}, "all"},
		{"channel beats category", Scoped{Server: level("all"), Category: level("nothing"), Channel: level("mentions_only")}, "mentions_only"},
		{"channel beats everything", Scoped{Global: level("all"), Server: level("all"), Category: level("all"), Channel: level("nothing")}, "nothing"},
		{"empty channel level inherits category", Scoped{Category: level("nothing"), Channel: level("")}, "nothing"},
		{"mute-only channel row inherits server", Scoped{Server: level("mentions_only"), Channel: mutedUntil(nil)}, "mentions_only"},
		{"empty server level falls through to global", Scoped{Global: level("mentions_only"), Server: level("")}, "mentions_only"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := Resolve(tc.s, now).Level; got != tc.want {
				t.Errorf("level = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestResolve_MuteAtAnyScopeAndExpiry(t *testing.T) {
	cases := []struct {
		name string
		s    Scoped
		want bool
	}{
		{"not muted", Scoped{Channel: level("all")}, false},
		{"channel muted indefinitely", Scoped{Channel: mutedUntil(nil)}, true},
		{"channel muted until later", Scoped{Channel: mutedUntil(at(time.Hour))}, true},
		{"channel mute expired", Scoped{Channel: mutedUntil(at(-time.Minute))}, false},
		{"channel mute ending exactly now has expired", Scoped{Channel: mutedUntil(at(0))}, false},
		{"category mute covers the channel", Scoped{Category: mutedUntil(at(time.Hour))}, true},
		{"server mute covers the channel", Scoped{Server: mutedUntil(nil)}, true},
		{"expired server mute", Scoped{Server: mutedUntil(at(-time.Hour))}, false},
		{"muted false with an end time is not muted", Scoped{Channel: &models.NotificationPreference{MuteEndsAt: at(time.Hour)}}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := Resolve(tc.s, now).Muted; got != tc.want {
				t.Errorf("muted = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestResolve_ServerFlags(t *testing.T) {
	r := Resolve(Scoped{}, now)
	if !r.MobilePush || r.SuppressEveryone || r.SuppressRoles {
		t.Errorf("defaults = %+v, want mobile push on and nothing suppressed", r)
	}
	r = Resolve(Scoped{Server: &models.NotificationPreference{SuppressEveryone: true, SuppressRoles: true, MobilePush: false}}, now)
	if r.MobilePush || !r.SuppressEveryone || !r.SuppressRoles {
		t.Errorf("server flags not applied: %+v", r)
	}
	// Flags are server-only: a channel row cannot carry them.
	r = Resolve(Scoped{Channel: &models.NotificationPreference{SuppressEveryone: true, MobilePush: false}}, now)
	if !r.MobilePush || r.SuppressEveryone {
		t.Errorf("channel row leaked server flags: %+v", r)
	}
}

func TestDecide(t *testing.T) {
	all := Resolved{Level: "all", MobilePush: true}
	mentions := Resolved{Level: "mentions_only", MobilePush: true}
	nothing := Resolved{Level: "nothing", MobilePush: true}
	muted := func(r Resolved) Resolved { r.Muted = true; return r }
	suppress := func(r Resolved, everyone, roles bool) Resolved {
		r.SuppressEveryone, r.SuppressRoles = everyone, roles
		return r
	}

	plain := Message{}
	direct := Message{DirectMention: true}
	everyone := Message{Everyone: true}
	role := Message{RoleMention: true}
	dm := Message{IsDM: true}

	cases := []struct {
		name string
		r    Resolved
		m    Message
		want Decision
	}{
		// Levels.
		{"all: plain message", all, plain, Decision{Notify: true}},
		{"all: direct mention", all, direct, Decision{Notify: true, Mention: true}},
		{"mentions: plain message is silent", mentions, plain, Decision{}},
		{"mentions: direct mention", mentions, direct, Decision{Notify: true, Mention: true}},
		{"mentions: @everyone", mentions, everyone, Decision{Notify: true, Mention: true}},
		{"mentions: role mention", mentions, role, Decision{Notify: true, Mention: true}},
		{"nothing: direct mention is silent", nothing, direct, Decision{}},

		// Mention through mute (Discord's rule).
		{"muted all: plain message is silent", muted(all), plain, Decision{}},
		{"muted all: direct mention notifies", muted(all), direct, Decision{Notify: true, Mention: true}},
		{"muted mentions: direct mention notifies", muted(mentions), direct, Decision{Notify: true, Mention: true}},
		{"muted: @everyone stays silent", muted(all), everyone, Decision{}},
		{"muted: role mention stays silent", muted(mentions), role, Decision{}},
		{"muted nothing: direct mention stays silent", muted(nothing), direct, Decision{}},

		// Suppress flags.
		{"suppressed @everyone is an ordinary message under all", suppress(all, true, false), everyone, Decision{Notify: true}},
		{"suppressed @everyone is silent under mentions", suppress(mentions, true, false), everyone, Decision{}},
		{"suppressed roles are silent under mentions", suppress(mentions, false, true), role, Decision{}},
		{"suppressed roles are ordinary under all", suppress(all, false, true), role, Decision{Notify: true}},
		{"suppressing @everyone leaves role mentions", suppress(mentions, true, false), role, Decision{Notify: true, Mention: true}},
		{"suppressing roles leaves @everyone", suppress(mentions, false, true), everyone, Decision{Notify: true, Mention: true}},
		{"suppress flags never hide a direct mention", suppress(mentions, true, true), Message{DirectMention: true, Everyone: true, RoleMention: true}, Decision{Notify: true, Mention: true}},

		// DMs count as mentions.
		{"dm under all", all, dm, Decision{Notify: true, Mention: true}},
		{"dm under mentions", mentions, dm, Decision{Notify: true, Mention: true}},
		{"dm under nothing is silent", nothing, dm, Decision{}},
		{"muted dm is silent", muted(all), dm, Decision{}},
		{"muted dm still notifies for a direct mention", muted(all), Message{IsDM: true, DirectMention: true}, Decision{Notify: true, Mention: true}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := Decide(tc.r, tc.m); got != tc.want {
				t.Errorf("Decide = %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestDecide_ExpiredMuteNotifiesAgain(t *testing.T) {
	s := Scoped{Channel: mutedUntil(at(15 * time.Minute))}
	if d := Decide(Resolve(s, now), Message{}); d.Notify {
		t.Fatalf("muted channel notified: %+v", d)
	}
	if d := Decide(Resolve(s, now.Add(16*time.Minute)), Message{}); !d.Notify {
		t.Fatalf("channel still silent after its mute ended: %+v", d)
	}
}

func TestMobilePlatform(t *testing.T) {
	for p, want := range map[string]bool{"ios": true, "android": true, "web": false, "electron": false, "": false} {
		if got := MobilePlatform(p); got != want {
			t.Errorf("MobilePlatform(%q) = %v, want %v", p, got, want)
		}
	}
}

func TestCountMentions(t *testing.T) {
	u := models.Unread{Count: 6, Mentions: []models.UnreadMention{
		{Direct: true},
		{Everyone: true},
		{Everyone: true, RoleIDs: []string{"mods"}},
		{RoleIDs: []string{"mods", "artists"}},
		{RoleIDs: []string{"artists"}},
	}}
	mine := []string{"mods"}
	cases := []struct {
		name string
		s    Scoped
		isDM bool
		want int32
	}{
		{"name, everyone and own roles; once per message", Scoped{}, false, 4},
		{"everyone suppressed", Scoped{Server: &models.NotificationPreference{SuppressEveryone: true}}, false, 3},
		{"roles suppressed", Scoped{Server: &models.NotificationPreference{SuppressRoles: true}}, false, 3},
		{"muted: by name only", Scoped{Channel: mutedUntil(nil)}, false, 1},
		{"a mute that ended", Scoped{Channel: mutedUntil(at(-time.Minute))}, false, 4},
		{"set to nothing", Scoped{Channel: level("nothing")}, false, 0},
		{"DM: every message", Scoped{}, true, 6},
		{"muted DM", Scoped{Channel: mutedUntil(nil)}, true, 1},
	}
	for _, tc := range cases {
		if got := CountMentions(Resolve(tc.s, now), tc.isDM, mine, u); got != tc.want {
			t.Errorf("%s: %d mentions, want %d", tc.name, got, tc.want)
		}
	}
}

func TestScopedFor(t *testing.T) {
	row := func(scopeType, id string) *models.NotificationPreference {
		return &models.NotificationPreference{ScopeType: scopeType, ScopeID: id}
	}
	global, server, category, channel := row("global", ""), row("server", "s"), row("category", "g"), row("channel", "c")
	all := []*models.NotificationPreference{row("server", "x"), global, server, category, channel, row("channel", "x")}
	if got := ScopedFor(all, "s", "g", "c"); got != (Scoped{Global: global, Server: server, Category: category, Channel: channel}) {
		t.Errorf("server channel: %+v", got)
	}
	if got := ScopedFor(all, "", "", "dm"); got != (Scoped{Global: global}) {
		t.Errorf("DM: %+v", got)
	}
}
