package store

import (
	"context"
	"fmt"
	"maps"
	"reflect"
	"slices"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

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

	var userIDs []string
	for _, n := range f.all() {
		userIDs = append(userIDs, f.ids[n])
	}
	all, categories, err := s.AccessibleChannels(ctx, userIDs, "")
	if err != nil {
		t.Fatalf("AccessibleChannels: %v", err)
	}
	inServer, _, err := s.AccessibleChannels(ctx, userIDs, f.serverID)
	if err != nil {
		t.Fatalf("AccessibleChannels in one server: %v", err)
	}
	for _, n := range f.all() {
		uid := f.ids[n]
		for id, srv := range all[uid] {
			if want := channels[id] != "dm"; want != (srv == f.serverID) {
				t.Errorf("%s: server of %s = %q", n, nameOr(channels, id), srv)
			}
		}
		// One server's answer is the whole one without the DMs.
		scoped := maps.Clone(all[uid])
		maps.DeleteFunc(scoped, func(_, srv string) bool { return srv != f.serverID })
		if !maps.Equal(inServer[uid], scoped) {
			t.Errorf("AccessibleChannels(%s) in one server = %v, want %v", n, inServer[uid], scoped)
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
		for id := range all[uid] {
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
		if _, got := all[f.ids[c.user]][c.channel]; got != c.want {
			t.Errorf("%s sees %s = %v, want %v", c.user, channels[c.channel], !c.want, c.want)
		}
	}
	// Categories go by their own overrides: erin sees a channel in mods, not
	// mods itself.
	for _, c := range []struct {
		user, category string
		want           bool
	}{
		{"owner", group, true}, {"bob", group, false}, {"erin", group, false},
		{"bob", open, true}, {"charlie", open, false},
	} {
		if srv, got := categories[f.ids[c.user]][c.category]; got != c.want || (got && srv != f.serverID) {
			t.Errorf("%s sees category %s = %v (server %q), want %v", c.user, c.category, got, srv, c.want)
		}
	}
}

func nameOr(names map[string]string, id string) string {
	if n, ok := names[id]; ok {
		return n
	}
	return "unknown:" + id
}

// The gateway sends new channels from here, so they must be what GetChannel,
// and so ListChannels, gives.
func TestGetChannelsAndCategories(t *testing.T) {
	f := newFixture(t, newTestPool(t))
	ctx := context.Background()
	slow, plain, category, gone := models.NewID(), models.NewID(), models.NewID(), models.NewID()
	f.exec(t, `INSERT INTO channel_groups (id, server_id, name, position) VALUES ($1, $2, 'cat', 3)`, category, f.serverID)
	f.exec(t, `INSERT INTO channels (id, server_id, name, type, topic, slow_mode_seconds, content_warning, channel_group_id) VALUES ($1, $2, 'slow', 1, 'topic', 30, 'nsfw', $3)`, slow, f.serverID, category)
	f.exec(t, `INSERT INTO channels (id, server_id, name, type) VALUES ($1, $2, 'plain', 1)`, plain, f.serverID)

	channels, categories, err := NewChannelPermissionStore(f.pool).GetChannelsAndCategories(ctx, []string{slow, plain, gone}, []string{category, gone})
	if err != nil {
		t.Fatal(err)
	}
	if len(channels) != 2 {
		t.Errorf("got %d channels, want 2", len(channels))
	}
	for _, got := range channels {
		want, err := NewChatStore(f.pool).GetChannel(ctx, got.ID)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("channel = %+v, want %+v", got, want)
		}
	}
	want, err := NewChannelGroupStore(f.pool).GetChannelGroup(ctx, category)
	if err != nil {
		t.Fatal(err)
	}
	if len(categories) != 1 || !reflect.DeepEqual(categories[0], want) {
		t.Errorf("categories = %+v, want %+v", categories, want)
	}
}

type queryCounter struct{ n int }

func (q *queryCounter) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	q.n++
	return ctx
}
func (q *queryCounter) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// Connecting costs the same few queries in 1 server or 40.
func TestAccessibleChannelsQueryCount(t *testing.T) {
	pool := newTestPool(t)
	counter := &queryCounter{}
	cfg := pool.Config()
	cfg.ConnConfig.Tracer = counter
	traced, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer traced.Close()
	s := NewChannelPermissionStore(traced)

	f := newFixture(t, pool)
	user := f.addMember(t, "member")
	query := func(wantChannels int) int {
		t.Helper()
		counter.n = 0
		got, _, err := s.AccessibleChannels(context.Background(), []string{user}, "")
		if err != nil {
			t.Fatal(err)
		}
		if len(got[user]) != wantChannels {
			t.Errorf("got %d channels, want %d", len(got[user]), wantChannels)
		}
		return counter.n
	}
	one := query(1)
	for i := 1; i < 40; i++ {
		g := newFixture(t, pool)
		f.exec(t, `INSERT INTO members (user_id, server_id) VALUES ($1, $2)`, user, g.serverID)
		for j := range 3 {
			f.exec(t, `INSERT INTO channels (id, server_id, name, type) VALUES ($1, $2, $3, 1)`, models.NewID(), g.serverID, fmt.Sprint(j))
		}
	}
	if many := query(1 + 39*4); many != one || one > 7 {
		t.Errorf("%d queries for 1 server, %d for 40; want the same, at most 7", one, many)
	}
}

// A 1:1 DM across a block, either way, is left out of AccessibleChannels (not
// GetUserChannels) for both participants, so the gateway sends neither the other's typing or
// reactions; a group DM with them both stays.
func TestAccessibleChannels_BlockedDM(t *testing.T) {
	f := newPrivateFixture(t)
	s := NewChannelPermissionStore(f.pool)
	ctx := context.Background()
	bob, charlie, dave := f.ids["bob"], f.ids["charlie"], f.ids["dave"]

	dm, group := models.NewID(), models.NewID()
	f.exec(t, `INSERT INTO channels (id, name, type) VALUES ($1, '', 3), ($2, '', 4)`, dm, group)
	f.exec(t, `INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2), ($1, $3)`, dm, bob, charlie)
	f.exec(t, `INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2), ($1, $3), ($1, $4)`, group, bob, charlie, dave)

	sees := func(user, channel string) bool {
		t.Helper()
		all, _, err := s.AccessibleChannels(ctx, []string{bob, charlie, dave}, "")
		if err != nil {
			t.Fatalf("AccessibleChannels: %v", err)
		}
		_, ok := all[user][channel]
		return ok
	}
	if !sees(bob, dm) || !sees(charlie, dm) {
		t.Fatal("setup: the DM is not accessible before any block")
	}
	if err := NewBlockStore(f.pool).BlockUser(ctx, charlie, bob); err != nil {
		t.Fatal(err)
	}
	if sees(bob, dm) || sees(charlie, dm) {
		t.Error("a DM across a block is still accessible")
	}
	if !sees(bob, group) || !sees(charlie, group) || !sees(dave, group) {
		t.Error("a group DM lost a participant over a block")
	}
	// HasChannelAccess, which the key service goes by, is unchanged, and so is
	// GetUserChannels, which reports use to find a message.
	if ok, err := s.HasChannelAccess(ctx, bob, dm); err != nil || !ok {
		t.Errorf("HasChannelAccess(bob, dm) = %v, %v; want true", ok, err)
	}
	if ids, err := NewChatStore(f.pool).GetUserChannels(ctx, bob); err != nil || !slices.Contains(ids, dm) {
		t.Errorf("GetUserChannels(bob) = %v, %v; want it to include the DM", ids, err)
	}
}
