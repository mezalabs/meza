package store

import (
	"context"
	"slices"
	"testing"

	"github.com/mezalabs/meza/internal/models"
)

// SearchMembers finds a server's members by nickname, display name or
// username, prefix matches first, and never anyone outside the server.
func TestSearchMembers(t *testing.T) {
	f := newFixture(t, newTestPool(t))
	ctx := context.Background()
	chat := NewChatStore(f.pool)

	named := func(username, displayName, nickname string) string {
		id := f.addMember(t, "x")
		f.exec(t, `UPDATE users SET username = $2, display_name = $3 WHERE id = $1`, id, username, displayName)
		f.exec(t, `UPDATE members SET nickname = NULLIF($3, '') WHERE user_id = $1 AND server_id = $2`, id, f.serverID, nickname)
		return id
	}
	f.exec(t, `UPDATE users SET username = 'owner_one', display_name = 'Owner' WHERE id = $1`, f.ownerID)
	alice := named("alice", "Alice Archer", "")
	malice := named("malice", "Mal", "")
	bob := named("bobby", "Robert", "Ace")
	percent := named("pct", "100% real", "")
	remote := named("alicia_remote", "Alicia", "")
	f.exec(t, `UPDATE users SET email = NULL, is_federated = true, home_server = 'https://home.example', remote_user_id = $1 WHERE id = $1`, remote)

	// Someone called alice in another server only.
	other := models.NewID()
	f.exec(t, `INSERT INTO servers (id, name, owner_id) VALUES ($1, 'other', $2)`, other, f.ownerID)
	stranger := f.addUser(t, "x")
	f.exec(t, `UPDATE users SET username = 'alice_elsewhere' WHERE id = $1`, stranger)
	f.exec(t, `INSERT INTO members (user_id, server_id) VALUES ($1, $2)`, stranger, other)

	// A role, to see it comes back.
	role := models.NewID()
	f.exec(t, `INSERT INTO roles (id, server_id, name, permissions, position) VALUES ($1, $2, 'r', 0, 1)`, role, f.serverID)
	f.exec(t, `INSERT INTO member_roles (user_id, server_id, role_id) VALUES ($1, $2, $3)`, alice, f.serverID, role)

	ids := func(query string, limit int, localOnly bool) []string {
		t.Helper()
		members, err := chat.SearchMembers(ctx, f.serverID, query, limit, localOnly)
		if err != nil {
			t.Fatalf("SearchMembers(%q): %v", query, err)
		}
		var out []string
		for _, m := range members {
			if m.ServerID != f.serverID {
				t.Errorf("%q: member of server %s", query, m.ServerID)
			}
			if m.UserID == alice && !slices.Contains(m.RoleIDs, role) {
				t.Errorf("%q: alice's roles %v, want %s", query, m.RoleIDs, role)
			}
			out = append(out, m.UserID)
		}
		return out
	}

	for name, c := range map[string]struct {
		query     string
		limit     int
		localOnly bool
		want      []string
	}{
		"prefix before contains": {"ali", 0, false, []string{alice, remote, malice}},
		"ignores case":           {"ALICE", 0, false, []string{alice, malice}},
		"local only":             {"ali", 0, true, []string{alice, malice}},
		"by display name":        {"archer", 0, false, []string{alice}},
		"by nickname":            {"ace", 0, false, []string{bob}},
		"% is literal":           {"0%", 0, false, []string{percent}},
		"% is no wildcard":       {"l%r", 0, false, nil},
		"_ is no wildcard":       {"l_c", 0, false, nil},
		"limited":                {"ali", 2, false, []string{alice, remote}},
		"everyone, by name":      {"", 0, true, []string{percent, bob, alice, malice, f.ownerID}},
		"no one":                 {"zzz", 0, false, nil},
	} {
		if got := ids(c.query, c.limit, c.localOnly); !slices.Equal(got, c.want) {
			t.Errorf("%s: got %v, want %v", name, got, c.want)
		}
	}
}
