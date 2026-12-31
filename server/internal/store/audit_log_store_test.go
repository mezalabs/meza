package store

import (
	"context"
	"testing"
	"time"

	"github.com/mezalabs/meza/internal/models"
)

func TestAuditLogStore(t *testing.T) {
	f := newFixture(t, newTestPool(t))
	ctx := context.Background()
	s := NewAuditLogStore(f.pool)
	mod := f.addMember(t, "mod")

	write := func(at time.Time, action, actor string) *models.AuditLogEntry {
		t.Helper()
		target, typ := f.ownerID, "user"
		e := &models.AuditLogEntry{
			ID: ulidAt(at), ServerID: f.serverID, Action: action, ActorID: actor,
			TargetID: &target, TargetType: &typ, Metadata: []byte(`{"options":{"reason":"spam"}}`), CreatedAt: at,
		}
		if err := s.CreateEntry(ctx, e); err != nil {
			t.Fatalf("CreateEntry: %v", err)
		}
		return e
	}

	now := time.Now()
	old := write(now.Add(-100*24*time.Hour), "member.ban", mod)
	var ids []string
	for i := range 5 {
		action := "member.kick"
		if i%2 == 0 {
			action = "role.update"
		}
		ids = append(ids, write(now.Add(time.Duration(i)*time.Second), action, f.ownerID).ID)
	}

	t.Run("writing the same ID again does nothing", func(t *testing.T) {
		again := *old
		again.Action = "member.kick"
		if err := s.CreateEntry(ctx, &again); err != nil {
			t.Fatalf("CreateEntry again: %v", err)
		}
		got, _ := s.ListEntries(ctx, f.serverID, AuditLogFilter{ActorID: mod}, 10)
		if len(got) != 1 || got[0].Action != "member.ban" {
			t.Errorf("entries = %+v, want the first write only", got)
		}
	})

	t.Run("pages newest first by ID", func(t *testing.T) {
		first, err := s.ListEntries(ctx, f.serverID, AuditLogFilter{}, 3)
		if err != nil {
			t.Fatal(err)
		}
		next, err := s.ListEntries(ctx, f.serverID, AuditLogFilter{Before: first[2].ID}, 3)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, e := range append(first, next...) {
			got = append(got, e.ID)
		}
		want := []string{ids[4], ids[3], ids[2], ids[1], ids[0], old.ID}
		if len(got) != len(want) {
			t.Fatalf("got %d entries, want %d", len(got), len(want))
		}
		for i := range want {
			if got[i] != want[i] {
				t.Errorf("entry %d = %s, want %s", i, got[i], want[i])
			}
		}
		if string(first[0].Metadata) == "" || *first[0].TargetType != "user" {
			t.Errorf("entry lost fields: %+v", first[0])
		}
	})

	t.Run("filters", func(t *testing.T) {
		got, _ := s.ListEntries(ctx, f.serverID, AuditLogFilter{Action: "role.update"}, 10)
		if len(got) != 3 {
			t.Errorf("role.update entries = %d, want 3", len(got))
		}
		got, _ = s.ListEntries(ctx, f.serverID, AuditLogFilter{ActorID: f.ownerID, Action: "member.kick"}, 10)
		if len(got) != 2 {
			t.Errorf("owner's kicks = %d, want 2", len(got))
		}
	})

	t.Run("a deleted moderator's entries stay, with no actor", func(t *testing.T) {
		f.exec(t, `DELETE FROM members WHERE user_id = $1`, mod)
		f.exec(t, `DELETE FROM users WHERE id = $1`, mod)
		got, _ := s.ListEntries(ctx, f.serverID, AuditLogFilter{Action: "member.ban"}, 10)
		if len(got) != 1 || got[0].ActorID != "" {
			t.Errorf("entries = %+v, want the ban with no actor", got)
		}
	})

	t.Run("retention deletes only old entries", func(t *testing.T) {
		n, err := s.DeleteEntriesBefore(ctx, now.Add(-90*24*time.Hour), 100)
		if err != nil || n != 1 {
			t.Fatalf("DeleteEntriesBefore = %d, %v; want 1", n, err)
		}
		got, _ := s.ListEntries(ctx, f.serverID, AuditLogFilter{}, 100)
		if len(got) != 5 {
			t.Errorf("%d entries left, want 5", len(got))
		}
	})
}

// ulidAt is an ID made at t, as models.NewID makes them now.
func ulidAt(t time.Time) string {
	id := models.FirstIDAt(t)
	return id[:10] + models.NewID()[10:]
}
