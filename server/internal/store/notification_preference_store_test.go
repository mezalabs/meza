package store

import (
	"context"
	"sort"
	"testing"
	"time"

	"github.com/mezalabs/meza/internal/models"
)

func TestNotificationPreferences_ScopedSelectionAndRoundTrip(t *testing.T) {
	pool := newTestPool(t)
	f := newFixture(t, pool)
	ctx := context.Background()
	ps := NewNotificationPreferenceStore(pool)

	bob := f.addMember(t, "bob")
	carol := f.addMember(t, "carol")
	catID, otherCat, otherChan := models.NewID(), models.NewID(), models.NewID()
	f.exec(t, `INSERT INTO channel_groups (id, server_id, name) VALUES ($1, $2, 'text'), ($3, $2, 'other')`, catID, f.serverID, otherCat)
	f.exec(t, `UPDATE channels SET channel_group_id = $1 WHERE id = $2`, catID, f.channelID)
	f.exec(t, `INSERT INTO channels (id, server_id, name, type) VALUES ($1, $2, 'random', 1)`, otherChan, f.serverID)

	end := time.Now().Add(time.Hour).UTC().Truncate(time.Microsecond)
	for _, p := range []*models.NotificationPreference{
		{UserID: bob, ScopeType: "global", Level: "mentions_only", MobilePush: true},
		{UserID: bob, ScopeType: "server", ScopeID: f.serverID, SuppressEveryone: true, SuppressRoles: true, MobilePush: false},
		{UserID: bob, ScopeType: "category", ScopeID: catID, Level: "nothing", MobilePush: true},
		{UserID: bob, ScopeType: "channel", ScopeID: f.channelID, Muted: true, MuteEndsAt: &end, MobilePush: true},
		// Not for this channel: must not be selected.
		{UserID: bob, ScopeType: "category", ScopeID: otherCat, Level: "all", MobilePush: true},
		{UserID: bob, ScopeType: "channel", ScopeID: otherChan, Level: "all", MobilePush: true},
		{UserID: carol, ScopeType: "channel", ScopeID: f.channelID, Muted: true, MobilePush: true},
	} {
		if err := ps.UpsertPreference(ctx, p); err != nil {
			t.Fatalf("upsert %+v: %v", p, err)
		}
	}

	got, err := ps.GetScopedPreferencesForUsers(ctx, []string{bob, carol, f.ownerID}, f.serverID, catID, f.channelID)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := got[f.ownerID]; ok {
		t.Error("user with no rows should be absent")
	}
	b := got[bob]
	if b == nil || b.Global == nil || b.Server == nil || b.Category == nil || b.Channel == nil {
		t.Fatalf("bob's scopes incomplete: %+v", b)
	}
	if b.Category.ScopeID != catID || b.Channel.ScopeID != f.channelID {
		t.Errorf("wrong rows selected: category %s, channel %s", b.Category.ScopeID, b.Channel.ScopeID)
	}
	if b.Channel.Level != "" || !b.Channel.Muted || b.Channel.MuteEndsAt == nil || !b.Channel.MuteEndsAt.Equal(end) {
		t.Errorf("mute row round trip: %+v", b.Channel)
	}
	if !b.Server.SuppressEveryone || !b.Server.SuppressRoles || b.Server.MobilePush || b.Server.Level != "" {
		t.Errorf("server row round trip: %+v", b.Server)
	}
	if c := got[carol]; c == nil || c.Channel == nil || !c.Channel.Muted || c.Channel.MuteEndsAt != nil {
		t.Errorf("carol's indefinite mute: %+v", c)
	}

	// A DM-style lookup (no server, no category) picks up only global + channel.
	got, err = ps.GetScopedPreferencesForUsers(ctx, []string{bob}, "", "", otherChan)
	if err != nil {
		t.Fatal(err)
	}
	if b := got[bob]; b == nil || b.Server != nil || b.Category != nil || b.Global == nil || b.Channel == nil {
		t.Errorf("dm-style lookup: %+v", got[bob])
	}

	// Upsert replaces every field.
	if err := ps.UpsertPreference(ctx, &models.NotificationPreference{UserID: bob, ScopeType: "channel", ScopeID: f.channelID, Level: "all", MobilePush: true}); err != nil {
		t.Fatal(err)
	}
	p, err := ps.GetPreference(ctx, bob, "channel", f.channelID)
	if err != nil || p == nil || p.Level != "all" || p.Muted || p.MuteEndsAt != nil {
		t.Errorf("after replace: %+v, %v", p, err)
	}
	if p, _ := ps.GetPreference(ctx, bob, "server", "missing"); p != nil {
		t.Errorf("missing row = %+v", p)
	}
}

func TestNotificationPreferences_Constraints(t *testing.T) {
	pool := newTestPool(t)
	f := newFixture(t, pool)
	ctx := context.Background()
	bob := f.addUser(t, "bob")

	bad := []struct {
		name string
		sql  string
	}{
		{"unknown scope", `INSERT INTO notification_preferences (user_id, scope_type, scope_id) VALUES ($1, 'guild', 'x')`},
		{"unknown level", `INSERT INTO notification_preferences (user_id, scope_type, scope_id, level) VALUES ($1, 'channel', 'x', 'loud')`},
		{"muted global", `INSERT INTO notification_preferences (user_id, scope_type, scope_id, muted) VALUES ($1, 'global', '', true)`},
		{"global suppress", `INSERT INTO notification_preferences (user_id, scope_type, scope_id, suppress_roles) VALUES ($1, 'global', '', true)`},
	}
	for _, tc := range bad {
		if _, err := pool.Exec(ctx, tc.sql, bob); err == nil {
			t.Errorf("%s: accepted", tc.name)
		}
	}
	// A level-less category row is fine.
	f.exec(t, `INSERT INTO notification_preferences (user_id, scope_type, scope_id, muted) VALUES ($1, 'category', 'c', true)`, bob)
}

func TestChannelAudienceAndRoleHolders(t *testing.T) {
	pool := newTestPool(t)
	f := newFixture(t, pool)
	ctx := context.Background()
	cs := NewChatStore(pool)

	bob := f.addMember(t, "bob")
	carol := f.addMember(t, "carol")

	sorted := func(ids []string) []string { sort.Strings(ids); return ids }
	eq := func(a, b []string) bool {
		a, b = sorted(append([]string(nil), a...)), sorted(append([]string(nil), b...))
		if len(a) != len(b) {
			return false
		}
		for i := range a {
			if a[i] != b[i] {
				return false
			}
		}
		return true
	}

	ids, err := cs.ListChannelAudienceUserIDs(ctx, f.channelID)
	if err != nil || !eq(ids, []string{f.ownerID, bob, carol}) {
		t.Errorf("public audience = %v, %v", ids, err)
	}

	private := models.NewID()
	f.exec(t, `INSERT INTO channels (id, server_id, name, type, is_private) VALUES ($1, $2, 'secret', 1, true)`, private, f.serverID)
	f.exec(t, `INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2)`, private, bob)
	ids, err = cs.ListChannelAudienceUserIDs(ctx, private)
	if err != nil || !eq(ids, []string{f.ownerID, bob}) {
		t.Errorf("private audience = %v, %v; want owner and bob", ids, err)
	}

	mods, artists := models.NewID(), models.NewID()
	f.exec(t, `INSERT INTO roles (id, server_id, name, permissions, position) VALUES ($1, $3, 'mods', 0, 1), ($2, $3, 'artists', 0, 2)`, mods, artists, f.serverID)
	f.exec(t, `INSERT INTO member_roles (user_id, server_id, role_id) VALUES ($1, $3, $4), ($2, $3, $5), ($1, $3, $5)`, bob, carol, f.serverID, mods, artists)

	ids, err = cs.ListUserIDsWithAnyRole(ctx, f.serverID, []string{mods}, []string{bob, carol, f.ownerID})
	if err != nil || !eq(ids, []string{bob}) {
		t.Errorf("mods holders = %v, %v", ids, err)
	}
	ids, _ = cs.ListUserIDsWithAnyRole(ctx, f.serverID, []string{mods, artists}, []string{bob, carol})
	if !eq(ids, []string{bob, carol}) {
		t.Errorf("mods or artists = %v (bob must appear once)", ids)
	}
	byServer, err := cs.ListMemberRoleIDsForUser(ctx, bob)
	if err != nil || !eq(byServer[f.serverID], []string{mods, artists}) || len(byServer) != 1 {
		t.Errorf("bob's roles = %v, %v", byServer, err)
	}
	if byServer, _ := cs.ListMemberRoleIDsForUser(ctx, f.ownerID); len(byServer) != 0 {
		t.Errorf("owner has no extra roles, got %v", byServer)
	}
	ids, _ = cs.ListUserIDsWithAnyRole(ctx, "other-server", []string{mods}, []string{bob})
	if len(ids) != 0 {
		t.Errorf("roles matched in another server: %v", ids)
	}
}
