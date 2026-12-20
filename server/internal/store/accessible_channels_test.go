package store

import (
	"context"
	"slices"
	"testing"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
)

// The gateway subscribes a connection to AccessibleChannels, so it must give
// the same answer as HasChannelAccess for every member and channel: public
// channels hidden by each kind of override, a private channel, a DM, and a
// second server the member is not in.
func TestAccessibleChannels_MatchesHasChannelAccess(t *testing.T) {
	f := newPrivateFixture(t)
	s := NewChannelPermissionStore(f.pool)
	cs := NewChatStore(f.pool)
	ctx := context.Background()

	channels := map[string]string{f.channelID: "public", f.private: "private"}
	channel := func(name string, groupID *string) string {
		id := models.NewID()
		f.exec(t, `INSERT INTO channels (id, server_id, name, type, channel_group_id) VALUES ($1, $2, $3, 1, $4)`, id, f.serverID, name, groupID)
		channels[id] = name
		return id
	}
	override := func(channelID, groupID, roleID, userID *string, allow, deny int64) {
		f.exec(t, `INSERT INTO permission_overrides (id, channel_id, channel_group_id, role_id, user_id, allow, deny) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			models.NewID(), channelID, groupID, roleID, userID, allow, deny)
	}
	bob, charlie, dave, erin := f.ids["bob"], f.ids["charlie"], f.ids["dave"], f.ids["erin"]
	helpers := f.role(t, "staff", 0)
	f.exec(t, `INSERT INTO member_roles (user_id, server_id, role_id) VALUES ($1, $2, $3)`, charlie, f.serverID, helpers)

	// Hidden from @everyone, shown to a role and to one user.
	staff := channel("staff", nil)
	override(&staff, nil, &f.serverID, nil, 0, permissions.ViewChannel)
	override(&staff, nil, &helpers, nil, permissions.ViewChannel, 0)
	override(&staff, nil, nil, &dave, permissions.ViewChannel, 0)
	// Hidden from one user only.
	noBob := channel("no-bob", nil)
	override(&noBob, nil, nil, &bob, 0, permissions.ViewChannel)
	// Hidden by its category, shown again by a channel override to erin.
	group := models.NewID()
	f.exec(t, `INSERT INTO channel_groups (id, server_id, name) VALUES ($1, $2, 'mods')`, group, f.serverID)
	override(nil, &group, &f.serverID, nil, 0, permissions.ViewChannel)
	mods := channel("mods", &group)
	override(&mods, nil, nil, &erin, permissions.ViewChannel, 0)
	// A category user deny.
	open := models.NewID()
	f.exec(t, `INSERT INTO channel_groups (id, server_id, name) VALUES ($1, $2, 'open')`, open, f.serverID)
	override(nil, &open, nil, &charlie, 0, permissions.ViewChannel)
	lounge := channel("lounge", &open)
	// A DM.
	dm := models.NewID()
	f.exec(t, `INSERT INTO channels (id, name, type) VALUES ($1, '', 3)`, dm)
	f.exec(t, `INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2), ($1, $3)`, dm, bob, charlie)
	channels[dm] = "dm"
	// Another server none of them are in, with an override naming bob.
	other := newFixture(t, f.pool)
	override(&other.channelID, nil, nil, &bob, permissions.ViewChannel, 0)

	for _, n := range f.all() {
		uid := f.ids[n]
		got, err := s.AccessibleChannels(ctx, uid)
		if err != nil {
			t.Fatalf("AccessibleChannels(%s): %v", n, err)
		}
		viaChat, err := cs.GetUserChannels(ctx, uid)
		if err != nil {
			t.Fatalf("GetUserChannels(%s): %v", n, err)
		}
		var gotNames, chatNames, want []string
		for _, id := range viaChat {
			chatNames = append(chatNames, nameOr(channels, id))
		}
		for id, name := range channels {
			ok, err := s.HasChannelAccess(ctx, uid, id)
			if err != nil {
				t.Fatalf("HasChannelAccess(%s, %s): %v", n, name, err)
			}
			if ok {
				want = append(want, name)
			}
		}
		for _, id := range got {
			gotNames = append(gotNames, nameOr(channels, id))
		}
		slices.Sort(gotNames)
		slices.Sort(chatNames)
		slices.Sort(want)
		if !slices.Equal(gotNames, want) {
			t.Errorf("AccessibleChannels(%s) = %v, want %v", n, gotNames, want)
		}
		if !slices.Equal(chatNames, want) {
			t.Errorf("GetUserChannels(%s) = %v, want %v", n, chatNames, want)
		}
	}

	// Spot checks, so the test fails if HasChannelAccess itself drifts.
	for _, c := range []struct {
		user, channel string
		want          bool
	}{
		{"charlie", staff, true}, {"dave", staff, true}, {"bob", staff, false}, {"frank", staff, true},
		{"bob", noBob, false}, {"charlie", noBob, true},
		{"erin", mods, true}, {"bob", mods, false}, {"owner", mods, true},
		{"charlie", lounge, false}, {"bob", lounge, true},
		{"bob", dm, true}, {"erin", dm, false},
	} {
		got, err := s.AccessibleChannels(ctx, f.ids[c.user])
		if err != nil {
			t.Fatal(err)
		}
		if slices.Contains(got, c.channel) != c.want {
			t.Errorf("%s sees %s = %v, want %v", c.user, channels[c.channel], !c.want, c.want)
		}
	}
}

func nameOr(names map[string]string, id string) string {
	if n, ok := names[id]; ok {
		return n
	}
	return "unknown:" + id
}
