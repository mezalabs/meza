package store

import (
	"context"
	"maps"
	"slices"
	"testing"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
)

// privateFixture is a server with one private channel and members who
// reach it, or don't, in each way the key rule has to tell apart.
type privateFixture struct {
	*fixture
	private string
	names   map[string]string // user ID -> name, for readable failures
	ids     map[string]string // name -> user ID
}

func newPrivateFixture(t *testing.T) *privateFixture {
	t.Helper()
	f := &privateFixture{fixture: newFixture(t, newTestPool(t)), private: models.NewID(),
		names: map[string]string{}, ids: map[string]string{}}
	f.name("owner", f.ownerID)

	// Created as CreateChannel does: is_private plus a ViewChannel deny on
	// @everyone, with the creator as a channel member.
	f.exec(t, `INSERT INTO channels (id, server_id, name, type, is_private) VALUES ($1, $2, 'secret', 1, true)`, f.private, f.serverID)
	f.exec(t, `INSERT INTO permission_overrides (id, channel_id, role_id, allow, deny) VALUES ($1, $2, $3, 0, $4)`,
		models.NewID(), f.private, f.serverID, permissions.ViewChannel)
	f.exec(t, `INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2)`, f.private, f.ownerID)

	// bob: an ordinary channel member with no roles.
	f.channelMember(t, f.member(t, "bob"))
	// grace: a channel member who is timed out.
	grace := f.member(t, "grace")
	f.channelMember(t, grace)
	f.exec(t, `UPDATE members SET timed_out_until = now() + interval '1 hour' WHERE user_id = $1`, grace)

	// charlie: a server member who is not in the channel.
	f.member(t, "charlie")
	// dave: a timed-out server member who is not in the channel.
	dave := f.member(t, "dave")
	f.exec(t, `UPDATE members SET timed_out_until = now() + interval '1 hour' WHERE user_id = $1`, dave)
	// erin: not in the channel, but her role has a ViewChannel allow on it.
	erin := f.member(t, "erin")
	helpers := f.role(t, "helpers", permissions.DefaultEveryonePermissions)
	f.exec(t, `INSERT INTO member_roles (user_id, server_id, role_id) VALUES ($1, $2, $3)`, erin, f.serverID, helpers)
	f.exec(t, `INSERT INTO permission_overrides (id, channel_id, role_id, allow, deny) VALUES ($1, $2, $3, $4, 0)`,
		models.NewID(), f.private, helpers, permissions.ViewChannel)
	// frank: not in the channel, but an administrator.
	frank := f.member(t, "frank")
	admins := f.role(t, "admins", permissions.Administrator)
	f.exec(t, `INSERT INTO member_roles (user_id, server_id, role_id) VALUES ($1, $2, $3)`, frank, f.serverID, admins)
	return f
}

func (f *privateFixture) name(n, id string) { f.names[id] = n; f.ids[n] = id }

func (f *privateFixture) member(t *testing.T, n string) string {
	t.Helper()
	id := f.addMember(t, n)
	f.name(n, id)
	return id
}

func (f *privateFixture) channelMember(t *testing.T, id string) {
	t.Helper()
	f.exec(t, `INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2)`, f.private, id)
}

func (f *privateFixture) role(t *testing.T, n string, perms int64) string {
	t.Helper()
	id := models.NewID()
	f.exec(t, `INSERT INTO roles (id, server_id, name, permissions, position)
	             SELECT $1, $2, $3, $4, COALESCE(MAX(position), 0) + 1 FROM roles WHERE server_id = $2`, id, f.serverID, n, perms)
	return id
}

func (f *privateFixture) listed(t *testing.T, s *ChannelPermissionStore, channelID string) []string {
	t.Helper()
	got, err := s.ListChannelAccessMembers(context.Background(), channelID, "", 1000)
	if err != nil {
		t.Fatalf("ListChannelAccessMembers: %v", err)
	}
	var names []string
	for _, m := range got {
		names = append(names, f.names[m.UserID])
	}
	slices.Sort(names)
	return names
}

// Who may hold a private channel's key: its members, the server owner and
// administrators, as CanReadChannelHistory and the chat service's
// requireChannelAccess decide. Overrides that grant ViewChannel
// don't reach a private channel, and a timeout changes nothing.
var wantPrivateHolders = []string{"bob", "frank", "grace", "owner"}

func TestListChannelAccessMembers_PrivateChannel(t *testing.T) {
	f := newPrivateFixture(t)
	s := NewChannelPermissionStore(f.pool)
	if got := f.listed(t, s, f.private); !slices.Equal(got, wantPrivateHolders) {
		t.Errorf("private channel key holders = %v, want %v", got, wantPrivateHolders)
	}
}

// A private channel whose @everyone ViewChannel deny is gone, as after
// "Sync permissions" with its category, or a category override copied over
// it at creation. The fast path used to hand its key to the whole server.
func TestListChannelAccessMembers_PrivateChannelWithoutDeny(t *testing.T) {
	f := newPrivateFixture(t)
	f.exec(t, `DELETE FROM permission_overrides WHERE channel_id = $1 AND role_id = $2`, f.private, f.serverID)
	f.exec(t, `DELETE FROM permission_overrides WHERE channel_id = $1`, f.private) // fast path: no overrides at all
	s := NewChannelPermissionStore(f.pool)
	if got := f.listed(t, s, f.private); !slices.Equal(got, wantPrivateHolders) {
		t.Errorf("private channel key holders = %v, want %v", got, wantPrivateHolders)
	}
}

// Public channels keep the ViewChannel rule.
func TestListChannelAccessMembers_PublicChannel(t *testing.T) {
	f := newPrivateFixture(t)
	s := NewChannelPermissionStore(f.pool)
	want := []string{"bob", "charlie", "dave", "erin", "frank", "grace", "owner"}
	if got := f.listed(t, s, f.channelID); !slices.Equal(got, want) {
		t.Errorf("public channel key holders = %v, want %v", got, want)
	}
}

func (f *privateFixture) all() []string {
	return slices.Sorted(maps.Keys(f.ids))
}

// The single-user and set checks apply the same rule as the list, so the key
// service's caller and recipient checks can't drift from who gets the key.
func TestHasChannelAccess_MatchesList(t *testing.T) {
	f := newPrivateFixture(t)
	s := NewChannelPermissionStore(f.pool)
	ctx := context.Background()

	var ids []string
	for _, n := range f.all() {
		ids = append(ids, f.ids[n])
	}
	ids = append(ids, ids[0], "no-such-user") // duplicates and strangers are fine
	allowed, err := s.FilterChannelAccess(ctx, f.private, ids)
	if err != nil {
		t.Fatalf("FilterChannelAccess: %v", err)
	}
	var filtered, single []string
	for _, n := range f.all() {
		if allowed[f.ids[n]] {
			filtered = append(filtered, n)
		}
		ok, err := s.HasChannelAccess(ctx, f.ids[n], f.private)
		if err != nil {
			t.Fatalf("HasChannelAccess(%s): %v", n, err)
		}
		if ok {
			single = append(single, n)
		}
	}
	if allowed["no-such-user"] {
		t.Error("FilterChannelAccess allowed an unknown user")
	}
	if !slices.Equal(filtered, wantPrivateHolders) {
		t.Errorf("FilterChannelAccess = %v, want %v", filtered, wantPrivateHolders)
	}
	if !slices.Equal(single, wantPrivateHolders) {
		t.Errorf("HasChannelAccess = %v, want %v", single, wantPrivateHolders)
	}
	if got, err := s.FilterChannelAccess(ctx, f.private, nil); err != nil || len(got) != 0 {
		t.Errorf("FilterChannelAccess(nil) = %v, %v; want empty", got, err)
	}

	// A user who leaves the server loses access even if a channel_members
	// row is left behind.
	f.exec(t, `DELETE FROM members WHERE user_id = $1`, f.ids["bob"])
	if ok, err := s.HasChannelAccess(ctx, f.ids["bob"], f.private); err != nil || ok {
		t.Errorf("HasChannelAccess(bob after leaving) = %v, %v; want false", ok, err)
	}
}

// Administrator through @everyone makes every member an administrator.
func TestHasChannelAccess_EveryoneAdministrator(t *testing.T) {
	f := newPrivateFixture(t)
	f.exec(t, `UPDATE roles SET permissions = permissions | $2 WHERE id = $1`, f.serverID, permissions.Administrator)
	s := NewChannelPermissionStore(f.pool)
	if got := f.listed(t, s, f.private); !slices.Equal(got, f.all()) {
		t.Errorf("private channel key holders = %v, want everyone %v", got, f.all())
	}
}

// Pages of a private channel's list join up to the whole list.
func TestListChannelAccessMembers_PrivatePagination(t *testing.T) {
	f := newPrivateFixture(t)
	s := NewChannelPermissionStore(f.pool)
	var names []string
	cursor := ""
	for range 10 {
		page, err := s.ListChannelAccessMembers(context.Background(), f.private, cursor, 1)
		if err != nil {
			t.Fatalf("ListChannelAccessMembers: %v", err)
		}
		if len(page) == 0 {
			break
		}
		if len(page) != 1 {
			t.Fatalf("page size = %d, want 1", len(page))
		}
		names = append(names, f.names[page[0].UserID])
		cursor = page[0].UserID
	}
	slices.Sort(names)
	if !slices.Equal(names, wantPrivateHolders) {
		t.Errorf("paged key holders = %v, want %v", names, wantPrivateHolders)
	}
}

// A DM's key holders are its participants.
func TestChannelAccess_DM(t *testing.T) {
	f := newPrivateFixture(t)
	dm := models.NewID()
	f.exec(t, `INSERT INTO channels (id, name, type) VALUES ($1, '', 3)`, dm)
	f.exec(t, `INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2), ($1, $3)`, dm, f.ids["bob"], f.ids["charlie"])
	s := NewChannelPermissionStore(f.pool)

	if got, want := f.listed(t, s, dm), []string{"bob", "charlie"}; !slices.Equal(got, want) {
		t.Errorf("DM key holders = %v, want %v", got, want)
	}
	for n, want := range map[string]bool{"bob": true, "charlie": true, "owner": false, "frank": false} {
		if ok, err := s.HasChannelAccess(context.Background(), f.ids[n], dm); err != nil || ok != want {
			t.Errorf("HasChannelAccess(%s, DM) = %v, %v; want %v", n, ok, err, want)
		}
	}
	if ok, err := s.CanReadChannelHistory(context.Background(), f.ids["bob"], dm); err != nil || ok {
		t.Errorf("CanReadChannelHistory(DM) = %v, %v; want false", ok, err)
	}
}

// CanReadChannelHistory is channel access plus ReadMessageHistory.
func TestCanReadChannelHistory_PrivateChannel(t *testing.T) {
	f := newPrivateFixture(t)
	s := NewChannelPermissionStore(f.pool)
	// bob holds the key but, like every ordinary private member, resolves
	// no permissions through the @everyone deny (a separate issue), so he
	// has no ReadMessageHistory. Nor does grace: her timeout grants nothing.
	want := map[string]bool{"owner": true, "frank": true, "grace": false,
		"bob": false, "charlie": false, "dave": false, "erin": false}
	for n, w := range want {
		ok, err := s.CanReadChannelHistory(context.Background(), f.ids[n], f.private)
		if err != nil || ok != w {
			t.Errorf("CanReadChannelHistory(%s) = %v, %v; want %v", n, ok, err, w)
		}
	}
	// On the public channel, everyone with ViewChannel and ReadMessageHistory.
	for _, n := range f.all() {
		ok, err := s.CanReadChannelHistory(context.Background(), f.ids[n], f.channelID)
		if err != nil || !ok {
			t.Errorf("CanReadChannelHistory(%s, public) = %v, %v; want true", n, ok, err)
		}
	}
}

// Chat attachments in a private channel follow channel access too.
func TestCheckAttachmentAccess_PrivateChannel(t *testing.T) {
	f := newPrivateFixture(t)
	id := f.completedUpload(t, f.ownerID, "plan.pdf")
	f.exec(t, `UPDATE attachments SET channel_id = $2, linked_at = now() WHERE id = $1`, id, f.private)
	access := NewMediaAccessStore(f.pool, NewChannelPermissionStore(f.pool))
	a := f.attachment(t, id)
	for _, n := range f.all() {
		want := slices.Contains(wantPrivateHolders, n)
		err := access.CheckAttachmentAccess(context.Background(), a, f.ids[n])
		if got := err == nil; got != want {
			t.Errorf("CheckAttachmentAccess(%s) = %v, want allowed=%v", n, err, want)
		}
	}
}

// The audit finds envelopes held by users without access to a private
// channel, says whether the key needs rotating, and deletes only those.
func TestPrivateChannelKeyLeaks(t *testing.T) {
	f := newPrivateFixture(t)
	s := NewChannelPermissionStore(f.pool)
	ctx := context.Background()
	envelope := func(ch, n string, v int) {
		f.exec(t, `INSERT INTO channel_key_envelopes (channel_id, user_id, key_version, envelope) VALUES ($1, $2, $3, $4)`,
			ch, f.ids[n], v, make([]byte, 93))
	}
	f.exec(t, `INSERT INTO channel_key_versions (channel_id, current_version) VALUES ($1, 2)`, f.private)
	for _, n := range []string{"owner", "bob", "frank"} {
		envelope(f.private, n, 1)
		envelope(f.private, n, 2)
	}
	envelope(f.private, "charlie", 1) // only an old version
	envelope(f.private, "dave", 2)    // the current one
	envelope(f.channelID, "charlie", 1)

	// A second private channel that only its members hold.
	other := models.NewID()
	f.exec(t, `INSERT INTO channels (id, server_id, name, type, is_private) VALUES ($1, $2, 'other', 1, true)`, other, f.serverID)
	f.exec(t, `INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2)`, other, f.ids["bob"])
	envelope(other, "bob", 1)

	// A DM, which some rows mark private; its participants are its rule.
	dm := models.NewID()
	f.exec(t, `INSERT INTO channels (id, name, type, is_private) VALUES ($1, '', 3, true)`, dm)
	f.exec(t, `INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2)`, dm, f.ids["bob"])
	envelope(dm, "bob", 1)

	leaks, err := s.FindPrivateChannelKeyLeaks(ctx)
	if err != nil {
		t.Fatalf("FindPrivateChannelKeyLeaks: %v", err)
	}
	if len(leaks) != 1 || leaks[0].ChannelID != f.private {
		t.Fatalf("leaks = %+v, want one, in the private channel", leaks)
	}
	var who []string
	for _, u := range leaks[0].Users {
		who = append(who, f.names[u.UserID])
	}
	if !slices.Equal(who, []string{"charlie", "dave"}) && !slices.Equal(who, []string{"dave", "charlie"}) {
		t.Errorf("leaked to %v, want charlie and dave", who)
	}
	if !leaks[0].NeedsRotation() {
		t.Error("NeedsRotation = false, want true (dave holds version 2)")
	}

	if _, err := s.DeletePrivateChannelKeyLeaks(ctx); err != nil {
		t.Fatalf("DeletePrivateChannelKeyLeaks: %v", err)
	}
	if leaks, err := s.FindPrivateChannelKeyLeaks(ctx); err != nil || len(leaks) != 0 {
		t.Fatalf("after delete: leaks = %+v, %v; want none", leaks, err)
	}
	var left int
	if err := f.pool.QueryRow(ctx, `SELECT count(*) FROM channel_key_envelopes`).Scan(&left); err != nil {
		t.Fatal(err)
	}
	if left != 9 { // 6 in the private channel, charlie's public one, bob's in other and the DM
		t.Errorf("%d envelopes left, want 9", left)
	}
}

func TestKeyLeakNeedsRotation(t *testing.T) {
	old := KeyLeak{CurrentVersion: 3, Users: []KeyLeakUser{{Versions: []int{1, 2}}}}
	if old.NeedsRotation() {
		t.Error("only old versions leaked: NeedsRotation = true, want false")
	}
	cur := KeyLeak{CurrentVersion: 3, Users: []KeyLeakUser{{Versions: []int{1}}, {Versions: []int{3}}}}
	if !cur.NeedsRotation() {
		t.Error("current version leaked: NeedsRotation = false, want true")
	}
}

// A private channel's members resolve their permissions past its @everyone
// ViewChannel deny, so an ordinary member can join its voice; a timeout, or
// a user override denying ViewChannel, still takes Connect away.
func TestEffectivePermissions_PrivateChannelMembers(t *testing.T) {
	f := newPrivateFixture(t)
	hank := f.member(t, "hank")
	f.channelMember(t, hank)
	f.exec(t, `INSERT INTO permission_overrides (id, channel_id, user_id, allow, deny) VALUES ($1, $2, $3, 0, $4)`,
		models.NewID(), f.private, hank, permissions.ViewChannel)
	s := NewChannelPermissionStore(f.pool)

	want := map[string]bool{"owner": true, "frank": true, "bob": true, "erin": true,
		"grace": false, "charlie": false, "dave": false, "hank": false}
	for n, w := range want {
		got, err := s.EffectivePermissions(context.Background(), f.ids[n], f.private)
		if err != nil || permissions.Has(got, permissions.Connect) != w {
			t.Errorf("EffectivePermissions(%s) has Connect = %v, %v; want %v", n, permissions.Has(got, permissions.Connect), err, w)
		}
	}
}

// A timeout doesn't reveal a public channel an override hides, to the key and
// media checks or to history reads, and doesn't hide one the member can see.
func TestChannelAccess_TimedOutOnHiddenPublicChannel(t *testing.T) {
	for _, scope := range []string{"channel role", "channel user", "category role", "category user"} {
		t.Run(scope, func(t *testing.T) {
			f := newPrivateFixture(t)
			s := NewChannelPermissionStore(f.pool)
			ctx := context.Background()
			dave := f.ids["dave"]

			var channelID, groupID, roleID, userID *string
			if scope == "channel role" || scope == "channel user" {
				channelID = &f.channelID
			} else {
				id := models.NewID()
				groupID = &id
				f.exec(t, `INSERT INTO channel_groups (id, server_id, name) VALUES ($1, $2, 'staff')`, id, f.serverID)
				f.exec(t, `UPDATE channels SET channel_group_id = $2 WHERE id = $1`, f.channelID, id)
			}
			if scope == "channel role" || scope == "category role" {
				roleID = &f.serverID
			} else {
				userID = &dave
			}
			f.exec(t, `INSERT INTO permission_overrides (id, channel_id, channel_group_id, role_id, user_id, allow, deny) VALUES ($1, $2, $3, $4, $5, 0, $6)`,
				models.NewID(), channelID, groupID, roleID, userID, permissions.ViewChannel)

			check := func(when string, want bool) {
				t.Helper()
				if ok, err := s.HasChannelAccess(ctx, dave, f.channelID); err != nil || ok != want {
					t.Errorf("%s: HasChannelAccess = %v, %v; want %v", when, ok, err, want)
				}
				if ok, err := s.CanReadChannelHistory(ctx, dave, f.channelID); err != nil || ok != want {
					t.Errorf("%s: CanReadChannelHistory = %v, %v; want %v", when, ok, err, want)
				}
				if got := slices.Contains(f.listed(t, s, f.channelID), "dave"); got != want {
					t.Errorf("%s: listed as a key holder = %v, want %v", when, got, want)
				}
			}
			check("hidden, timed out", false)

			// Shown again to dave alone.
			f.exec(t, `DELETE FROM permission_overrides WHERE user_id = $1`, dave)
			f.exec(t, `INSERT INTO permission_overrides (id, channel_id, user_id, allow, deny) VALUES ($1, $2, $3, $4, 0)`,
				models.NewID(), f.channelID, dave, permissions.ViewChannel)
			check("allowed, timed out", true)
		})
	}
}
