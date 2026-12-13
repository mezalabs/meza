package store

import (
	"context"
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
	got, err := s.ListMembersWithViewChannel(context.Background(), channelID, "", 1000)
	if err != nil {
		t.Fatalf("ListMembersWithViewChannel: %v", err)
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
// requireChannelAccess decide. Overrides that grant ViewChannel, and the
// timeout rule that keeps ViewChannel, don't reach a private channel.
var wantPrivateHolders = []string{"bob", "frank", "grace", "owner"}

func TestListMembersWithViewChannel_PrivateChannel(t *testing.T) {
	f := newPrivateFixture(t)
	s := NewChannelPermissionStore(f.pool)
	if got := f.listed(t, s, f.private); !slices.Equal(got, wantPrivateHolders) {
		t.Errorf("private channel key holders = %v, want %v", got, wantPrivateHolders)
	}
}

// A private channel whose @everyone ViewChannel deny is gone, as after
// "Sync permissions" with its category, or a category override copied over
// it at creation. The fast path used to hand its key to the whole server.
func TestListMembersWithViewChannel_PrivateChannelWithoutDeny(t *testing.T) {
	f := newPrivateFixture(t)
	f.exec(t, `DELETE FROM permission_overrides WHERE channel_id = $1 AND role_id = $2`, f.private, f.serverID)
	f.exec(t, `DELETE FROM permission_overrides WHERE channel_id = $1`, f.private) // fast path: no overrides at all
	s := NewChannelPermissionStore(f.pool)
	if got := f.listed(t, s, f.private); !slices.Equal(got, wantPrivateHolders) {
		t.Errorf("private channel key holders = %v, want %v", got, wantPrivateHolders)
	}
}

// Public channels keep the ViewChannel rule.
func TestListMembersWithViewChannel_PublicChannel(t *testing.T) {
	f := newPrivateFixture(t)
	s := NewChannelPermissionStore(f.pool)
	want := []string{"bob", "charlie", "dave", "erin", "frank", "grace", "owner"}
	if got := f.listed(t, s, f.channelID); !slices.Equal(got, want) {
		t.Errorf("public channel key holders = %v, want %v", got, want)
	}
}
