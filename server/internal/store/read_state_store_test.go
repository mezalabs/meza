package store

import (
	"context"
	"testing"
	"time"

	"github.com/mezalabs/meza/internal/models"
)

func TestUnreadStarts(t *testing.T) {
	pool := newTestPool(t)
	f := newFixture(t, pool)
	day := func(n int) time.Time {
		return time.Date(2026, 1, n, 0, 0, 0, 0, time.UTC)
	}
	// The rule is the latest of these, so each case makes another one win.
	const join, start, added = 5, 10, 20
	f.exec(t, `UPDATE unread_counting_start SET started_at = $1`, day(start))

	channel := func(private bool) string {
		id := models.NewID()
		f.exec(t, `INSERT INTO channels (id, server_id, name, type, is_private) VALUES ($1, $2, $1, 1, $3)`, id, f.serverID, private)
		return id
	}
	dm := func(status string) string {
		id := models.NewID()
		f.exec(t, `INSERT INTO channels (id, name, type, is_private, dm_status) VALUES ($1, 'dm', 4, true, $2)`, id, status)
		return id
	}
	public, private, byRole, opened := f.channelID, channel(true), channel(true), channel(false)
	group, oldDM, pending, declined := dm("active"), dm("active"), dm("pending"), dm("declined")
	all := []string{public, private, byRole, opened, group, oldDM, pending, declined, "gone"}

	member := func(joined int) string {
		id := f.addMember(t, "reader")
		f.exec(t, `UPDATE members SET joined_at = $2 WHERE user_id = $1`, id, day(joined))
		add := func(channelID string, at int) {
			f.exec(t, `INSERT INTO channel_members (channel_id, user_id, added_at) VALUES ($1, $2, $3)`, channelID, id, day(at))
		}
		add(public, added) // says nothing: they could see it before
		add(private, added)
		add(group, added)
		add(oldDM, 1)
		add(pending, added)
		add(declined, added)
		f.exec(t, `INSERT INTO channel_read_states (user_id, channel_id, last_read_message_id) VALUES ($1, $2, '01')`, id, opened)
		return id
	}
	for name, tc := range map[string]struct{ joined, want int }{
		"joined long ago": {join, start},
		"joined since":    {15, 15},
	} {
		t.Run(name, func(t *testing.T) {
			got, err := NewReadStateStore(pool).UnreadStarts(context.Background(), member(tc.joined), all)
			if err != nil {
				t.Fatal(err)
			}
			want := map[string]time.Time{
				public: day(tc.want), byRole: day(tc.want),
				private: day(added), group: day(added), pending: day(added),
				oldDM: day(start),
			}
			if len(got) != len(want) {
				t.Errorf("got %d channels, want %d: %v", len(got), len(want), got)
			}
			for id, at := range want {
				if !got[id].Equal(at) {
					t.Errorf("%s starts at %v, want %v", id, got[id], at)
				}
			}
		})
	}
}
