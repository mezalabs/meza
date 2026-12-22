package main

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/livekit/protocol/livekit"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/subjects"
	"github.com/mezalabs/meza/internal/testutil"
)

// sweepFixture: two servers, each with a voice channel whose room is live.
type sweepFixture struct {
	svc            *voiceService
	cs             *mockChatStore
	lk             *mockLKClient
	access         *mockAccess
	serverA, chanA string
	serverB, chanB string
}

func newSweepFixture(t *testing.T) *sweepFixture {
	t.Helper()
	f := &sweepFixture{
		cs:      newMockChatStore(),
		lk:      newMockLKClient(),
		access:  &mockAccess{denied: map[string]bool{}, perms: map[string]int64{}},
		serverA: models.NewID(), chanA: models.NewID(),
		serverB: models.NewID(), chanB: models.NewID(),
	}
	f.svc = &voiceService{chatStore: f.cs, access: f.access, lkClient: f.lk}
	for _, sc := range [][2]string{{f.serverA, f.chanA}, {f.serverB, f.chanB}} {
		f.cs.addChannel(&models.Channel{ID: sc[1], ServerID: sc[0], Type: channelTypeVoice})
		f.lk.rooms[roomName(sc[1])] = true
	}
	return f
}

// join puts identity in channelID's room.
func (f *sweepFixture) join(channelID, identity string) {
	room := roomName(channelID)
	f.lk.participants[room] = append(f.lk.participants[room], &livekit.ParticipantInfo{Identity: identity})
}

func (f *sweepFixture) removed() []string { return removedFrom(f.lk) }

// removedFrom lists, sorted, the room/identity of everyone lk removed.
func removedFrom(lk *mockLKClient) []string {
	lk.mu.Lock()
	defer lk.mu.Unlock()
	var out []string
	for _, r := range lk.removed {
		out = append(out, r.Room+"/"+r.Identity)
	}
	slices.Sort(out)
	return out
}

// Whoever can no longer join a room, by any route, is removed from it; the
// rest stay.
func TestSweepRemovesParticipantsWithoutAccess(t *testing.T) {
	f := newSweepFixture(t)
	stays, kicked, hidden, noConnect := models.NewID(), models.NewID(), models.NewID(), models.NewID()
	for _, u := range []string{stays, kicked, hidden, noConnect} {
		f.join(f.chanA, u)
	}
	f.join(f.chanA, previewIdentityPrefix+kicked)
	f.join(f.chanA, previewIdentityPrefix+stays)

	f.access.denied[kicked] = true                                          // kicked, banned or left: channel access needs membership
	f.access.denied[hidden] = true                                          // channel made private, override
	f.access.perms[noConnect] = permissions.ViewChannel | permissions.Speak // role lost Connect

	f.svc.sweepRooms(context.Background(), nil)

	room := roomName(f.chanA)
	want := []string{room + "/" + hidden, room + "/" + kicked, room + "/" + noConnect, room + "/" + previewIdentityPrefix + kicked}
	slices.Sort(want)
	if got := f.removed(); !slices.Equal(got, want) {
		t.Fatalf("removed %v, want %v", got, want)
	}
}

// A sweep for one server leaves the other servers' rooms alone.
func TestSweepScopedToServer(t *testing.T) {
	f := newSweepFixture(t)
	a, b := models.NewID(), models.NewID()
	f.join(f.chanA, a)
	f.join(f.chanB, b)
	f.access.denied[a] = true
	f.access.denied[b] = true

	f.svc.sweepRooms(context.Background(), map[string]bool{f.serverB: true})

	if got, want := f.removed(), []string{roomName(f.chanB) + "/" + b}; !slices.Equal(got, want) {
		t.Fatalf("removed %v, want %v", got, want)
	}
}

// The room of a deleted channel is closed, ending the call for everyone in it.
func TestSweepDeletesRoomOfDeletedChannel(t *testing.T) {
	f := newSweepFixture(t)
	f.join(f.chanA, models.NewID())
	f.lk.rooms["other-app-room"] = true
	delete(f.cs.channels, f.chanA)

	f.svc.sweepRooms(context.Background(), nil)

	if want := []string{roomName(f.chanA)}; !slices.Equal(f.lk.deleted, want) {
		t.Fatalf("deleted rooms %v, want %v", f.lk.deleted, want)
	}
}

// A kick reaches the voice service over NATS and removes the user within
// moments, not when the periodic sweep comes round.
func TestSweeperEvictsOnServerSignal(t *testing.T) {
	for name, subject := range map[string]func(string) string{
		"member":  subjects.ServerMember,
		"access":  subjects.ServerAccess,
		"channel": subjects.ServerChannel,
	} {
		t.Run(name, func(t *testing.T) {
			nc := testutil.StartTestNATS(t)
			f := newSweepFixture(t)
			kicked := models.NewID()
			f.join(f.chanA, kicked)
			f.access.denied[kicked] = true

			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if err := newAccessSweeper(f.svc).run(ctx, nc); err != nil {
				t.Fatal(err)
			}
			if err := nc.Publish(subject(f.serverA), nil); err != nil {
				t.Fatal(err)
			}
			want := []string{roomName(f.chanA) + "/" + kicked}
			waitFor(t, func() bool { return slices.Equal(f.removed(), want) })
		})
	}
}

// Someone removed comes straight back with the token they still hold: the
// watch on them removes them again without waiting for the next full sweep,
// until their access returns.
func TestEvictedParticipantRemovedAgainOnRejoin(t *testing.T) {
	f := newSweepFixture(t)
	kicked := models.NewID()
	f.join(f.chanA, kicked)
	f.access.denied[kicked] = true
	a := newAccessSweeper(f.svc)
	a.schedule("")
	waitFor(t, func() bool { return len(f.removed()) == 1 })

	// The mock keeps them listed, as if they rejoined at once.
	a.recheckEvicted(context.Background())
	if got := len(f.removed()); got != 2 {
		t.Fatalf("removed %d times after rejoining, want 2", got)
	}

	f.access.mu.Lock()
	delete(f.access.denied, kicked)
	f.access.mu.Unlock()
	a.recheckEvicted(context.Background())
	a.mu.Lock()
	watched := len(a.evicted)
	a.mu.Unlock()
	if got := len(f.removed()); got != 2 || watched != 0 {
		t.Fatalf("after access returned: removed %d times, still watching %d", got, watched)
	}
}

func waitFor(t *testing.T, done func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !done() {
		if time.Now().After(deadline) {
			t.Fatal("timed out")
		}
		time.Sleep(20 * time.Millisecond)
	}
}
