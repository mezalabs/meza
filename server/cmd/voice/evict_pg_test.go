package main

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/livekit/protocol/livekit"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// The sweep's check, on the real stores: an owner, a member who is kicked,
// and one shut out when the channel is made private, all in one call.
func TestSweepOnPostgres(t *testing.T) {
	pool := testutil.NewPostgres(t)
	ctx := context.Background()
	newUser := func() string {
		id := models.NewID()
		if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, username) VALUES ($1, $2, $3)`,
			id, id+"@example.test", "u"+strings.ToLower(id)); err != nil {
			t.Fatal(err)
		}
		return id
	}
	owner, kicked, shutOut := newUser(), newUser(), newUser()

	cs := store.NewChatStore(pool)
	srv, err := cs.CreateServer(ctx, "s", owner, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, u := range []string{kicked, shutOut} {
		if err := cs.AddMember(ctx, u, srv.ID); err != nil {
			t.Fatal(err)
		}
	}
	ch, err := cs.CreateChannel(ctx, srv.ID, "voice", channelTypeVoice, false, "")
	if err != nil {
		t.Fatal(err)
	}

	lk := newMockLKClient()
	room := roomName(ch.ID)
	lk.rooms[room] = true
	for _, u := range []string{owner, kicked, shutOut} {
		lk.participants[room] = append(lk.participants[room], &livekit.ParticipantInfo{Identity: u})
	}
	svc := &voiceService{chatStore: cs, access: store.NewChannelPermissionStore(pool), lkClient: lk}

	svc.sweepRooms(ctx, nil)
	if len(lk.removed) != 0 {
		t.Fatalf("removed %v while everyone still had access", lk.removed)
	}

	if err := cs.RemoveMember(ctx, kicked, srv.ID); err != nil {
		t.Fatal(err)
	}
	private := true
	if _, err := cs.UpdateChannel(ctx, ch.ID, nil, nil, nil, &private, nil, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	svc.sweepRooms(ctx, nil)
	var got []string
	for _, r := range lk.removed {
		got = append(got, r.Identity)
	}
	slices.Sort(got)
	want := []string{kicked, shutOut}
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("removed %v, want %v (the owner keeps access)", got, want)
	}

	if err := cs.DeleteChannel(ctx, ch.ID); err != nil {
		t.Fatal(err)
	}
	svc.sweepRooms(ctx, nil)
	if !slices.Equal(lk.deleted, []string{room}) {
		t.Fatalf("deleted rooms %v, want the deleted channel's", lk.deleted)
	}
}
