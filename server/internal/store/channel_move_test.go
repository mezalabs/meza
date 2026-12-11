package store

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
)

// chans builds channels from "id:group" specs, in order; "v" ids are voice
// channels whose companion is the same id with a "t" suffix.
func chans(specs ...string) []*models.Channel {
	var out []*models.Channel
	for i, s := range specs {
		id, group, _ := strings.Cut(s, ":")
		c := &models.Channel{ID: id, ChannelGroupID: group, Position: i}
		if strings.HasPrefix(id, "v") && !strings.HasSuffix(id, "t") {
			c.VoiceTextChannelID = id + "t"
		}
		out = append(out, c)
	}
	return out
}

func ids(cs []*models.Channel) string {
	var s []string
	for _, c := range cs {
		s = append(s, c.ID)
	}
	return strings.Join(s, " ")
}

func TestPlanChannelMove(t *testing.T) {
	base := []string{"a:", "b:", "c:g1", "d:g1", "v1:g1", "v1t:g1", "e:g2"}
	tests := []struct {
		name, channel, group, before string
		want                         string
		wantErr                      error
	}{
		{name: "reorder within a category", channel: "d", group: "g1", before: "c", want: "a b d c v1 v1t e"},
		{name: "last in its own category", channel: "c", group: "g1", want: "a b d v1 c v1t e"},
		{name: "into another category before a channel", channel: "a", group: "g2", before: "e", want: "b c d v1 v1t a e"},
		{name: "last in another category", channel: "c", group: "g2", want: "a b d v1 v1t e c"},
		{name: "into an empty category", channel: "c", group: "g3", want: "a b d v1 v1t e c"},
		{name: "out to no category", channel: "e", group: "", before: "a", want: "e a b c d v1 v1t"},
		{name: "last with no category", channel: "c", group: "", want: "a b c d v1 v1t e"},
		{name: "voice channel moves, companion stays put", channel: "v1", group: "g1", before: "c", want: "a b v1 c d v1t e"},
		{name: "anchor in another category", channel: "a", group: "g2", before: "c", wantErr: ErrInvalidChannelMove},
		{name: "anchor is a companion", channel: "a", group: "g1", before: "v1t", wantErr: ErrInvalidChannelMove},
		{name: "anchor is itself", channel: "c", group: "g1", before: "c", wantErr: ErrInvalidChannelMove},
		{name: "anchor unknown", channel: "c", group: "g1", before: "zz", wantErr: ErrInvalidChannelMove},
		{name: "companion cannot move", channel: "v1t", group: "g2", wantErr: ErrInvalidChannelMove},
		{name: "channel unknown", channel: "zz", group: "g1", wantErr: ErrNotFound},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := planChannelMove(chans(base...), tt.channel, tt.group, tt.before)
			if tt.wantErr != nil {
				if !errors.Is(err, tt.wantErr) {
					t.Fatalf("err = %v, want %v", err, tt.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected err: %v", err)
			}
			if ids(got) != tt.want {
				t.Errorf("order = %q, want %q", ids(got), tt.want)
			}
		})
	}
}

func TestMoveChannelPostgres(t *testing.T) {
	pool := newTestPool(t)
	f := newFixture(t, pool)
	s := NewChatStore(pool)
	ctx := context.Background()

	g1, g2 := models.NewID(), models.NewID()
	f.exec(t, `INSERT INTO channel_groups (id, server_id, name, position) VALUES ($1, $3, 'one', 0), ($2, $3, 'two', 1)`, g1, g2, f.serverID)
	// f.channelID is "design", ungrouped at position 0.
	a, b := models.NewID(), models.NewID()
	f.exec(t, `INSERT INTO channels (id, server_id, name, type, position, channel_group_id, permissions_synced) VALUES
		($1, $3, 'a', 1, 1, $4, true), ($2, $3, 'b', 1, 2, $4, true)`, a, b, f.serverID, g1)
	f.exec(t, `INSERT INTO permission_overrides (id, channel_group_id, role_id, allow, deny) VALUES ($1, $2, $3, 0, $4)`,
		models.NewID(), g1, f.serverID, permissions.SendMessages)

	order := func() string {
		rows, err := pool.Query(ctx, `SELECT id, position, COALESCE(channel_group_id, '') FROM channels WHERE server_id = $1 ORDER BY position`, f.serverID)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var got []string
		for i := 0; rows.Next(); i++ {
			var id, group string
			var pos int
			if err := rows.Scan(&id, &pos, &group); err != nil {
				t.Fatal(err)
			}
			if pos != i {
				t.Errorf("position %d at index %d: positions are not renumbered", pos, i)
			}
			name, ok := map[string]string{f.channelID: "design", a: "a", b: "b"}[id]
			if !ok {
				continue
			}
			grp := map[string]string{"": "-", g1: "g1", g2: "g2"}[group]
			got = append(got, name+":"+grp)
		}
		return strings.Join(got, " ")
	}

	// Reorder within g1: b before a. Sync flags are untouched.
	changed, err := s.MoveChannel(ctx, f.serverID, b, g1, a, false)
	if err != nil {
		t.Fatalf("reorder: %v", err)
	}
	if got := order(); got != "design:- b:g1 a:g1" {
		t.Fatalf("after reorder = %q", got)
	}
	if len(changed) != 2 || !changed[0].PermissionsSynced {
		t.Fatalf("reorder changed %d channels, synced=%v", len(changed), changed[0].PermissionsSynced)
	}

	// Into g2: no longer synced.
	if _, err := s.MoveChannel(ctx, f.serverID, a, g2, "", false); err != nil {
		t.Fatalf("move to g2: %v", err)
	}
	if got := order(); got != "design:- b:g1 a:g2" {
		t.Fatalf("after move to g2 = %q", got)
	}
	var synced bool
	if err := pool.QueryRow(ctx, `SELECT permissions_synced FROM channels WHERE id = $1`, a).Scan(&synced); err != nil || synced {
		t.Fatalf("a synced = %v, err %v; want unsynced after changing category", synced, err)
	}

	// Synced b leaving for no category copies g1's overrides, which needs
	// mayCopyOverrides; refused, nothing changes.
	if _, err := s.MoveChannel(ctx, f.serverID, b, "", f.channelID, false); !errors.Is(err, ErrMoveNeedsOverrideCopy) {
		t.Fatalf("err = %v, want ErrMoveNeedsOverrideCopy", err)
	}
	if got := order(); got != "design:- b:g1 a:g2" {
		t.Fatalf("refused move changed the order: %q", got)
	}
	if _, err := s.MoveChannel(ctx, f.serverID, b, "", f.channelID, true); err != nil {
		t.Fatalf("move out: %v", err)
	}
	if got := order(); got != "b:- design:- a:g2" {
		t.Fatalf("after move out = %q", got)
	}
	var deny int64
	if err := pool.QueryRow(ctx, `SELECT deny FROM permission_overrides WHERE channel_id = $1 AND role_id = $2`, b, f.serverID).Scan(&deny); err != nil || deny != permissions.SendMessages {
		t.Fatalf("copied override deny = %d, err %v", deny, err)
	}

	// A voice channel takes its hidden companion text channel along.
	v, vt := models.NewID(), models.NewID()
	f.exec(t, `INSERT INTO channels (id, server_id, name, type, position) VALUES ($1, $2, 'vt', 1, 10)`, vt, f.serverID)
	f.exec(t, `INSERT INTO channels (id, server_id, name, type, position, voice_text_channel_id) VALUES ($1, $2, 'v', 2, 9, $3)`, v, f.serverID, vt)
	if _, err := s.MoveChannel(ctx, f.serverID, v, g2, a, false); err != nil {
		t.Fatalf("move voice: %v", err)
	}
	var vtGroup string
	if err := pool.QueryRow(ctx, `SELECT COALESCE(channel_group_id, '') FROM channels WHERE id = $1`, vt).Scan(&vtGroup); err != nil || vtGroup != g2 {
		t.Fatalf("companion group = %q, err %v; want g2", vtGroup, err)
	}
	if _, err := s.MoveChannel(ctx, f.serverID, vt, g1, "", true); !errors.Is(err, ErrInvalidChannelMove) {
		t.Fatalf("moving a companion err = %v, want ErrInvalidChannelMove", err)
	}

	// A category from another server is not found.
	other := newFixture(t, pool)
	foreign := models.NewID()
	other.exec(t, `INSERT INTO channel_groups (id, server_id, name, position) VALUES ($1, $2, 'x', 0)`, foreign, other.serverID)
	if _, err := s.MoveChannel(ctx, f.serverID, a, foreign, "", true); !errors.Is(err, ErrNotFound) {
		t.Fatalf("foreign group err = %v, want ErrNotFound", err)
	}
	// A channel from another server is not found either.
	if _, err := s.MoveChannel(ctx, f.serverID, other.channelID, g1, "", true); !errors.Is(err, ErrNotFound) {
		t.Fatalf("foreign channel err = %v, want ErrNotFound", err)
	}
}
