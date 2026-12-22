package main

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/subjects"
)

// fakeBlocks is a block list that can change mid-test.
type fakeBlocks struct {
	mu      sync.Mutex
	blocked map[string][]string
}

func (f *fakeBlocks) ListBlockedEither(_ context.Context, userID string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.blocked[userID], nil
}

func (f *fakeBlocks) set(a, b string, blocked bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if blocked {
		f.blocked = map[string][]string{a: {b}, b: {a}}
	} else {
		f.blocked = nil
	}
}

// Presence updates don't cross a block, either way, and come back once it is
// lifted and the gateway reloads. Everyone else in the server still gets
// them. A new block sends the other as offline.
func TestPresenceFanoutSkipsBlocks(t *testing.T) {
	blocker, blocked, bystander := models.NewID(), models.NewID(), models.NewID()
	serverID := models.NewID()
	srv, nc, gw, store := setupGatewayTest(t, blocker, nil)
	store.mu.Lock()
	for _, u := range []string{blocker, blocked, bystander} {
		store.userServers[u] = []string{serverID}
	}
	store.mu.Unlock()
	blocks := &fakeBlocks{}
	blocks.set(blocker, blocked, true)
	gw.blocks = blocks

	conns := map[string]*websocket.Conn{}
	for _, u := range []string{blocker, blocked, bystander} {
		conns[u] = dialWS(t, srv, u)
		readEnvelope(t, conns[u]) // READY
	}

	publish := func(userID string) {
		t.Helper()
		data, err := proto.Marshal(&v1.Event{
			Type:    v1.EventType_EVENT_TYPE_PRESENCE_UPDATE,
			Payload: &v1.Event_PresenceUpdate{PresenceUpdate: &v1.GetPresenceResponse{UserId: userID, Status: v1.PresenceStatus_PRESENCE_STATUS_ONLINE}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := nc.Publish(subjects.PresenceUpdate(userID), data); err != nil {
			t.Fatal(err)
		}
		nc.Flush()
	}
	// next is whose presence update reaches conn next.
	next := func(conn *websocket.Conn) string {
		t.Helper()
		return readEvent(t, conn).GetPresenceUpdate().GetUserId()
	}

	// Each side's update, then the bystander's: across the block the
	// bystander's is the first to arrive. Everyone in the server, the sender
	// included, gets the rest.
	for _, c := range []struct{ from, to string }{{blocked, blocker}, {blocker, blocked}} {
		publish(c.from)
		publish(bystander)
		if got := next(conns[c.to]); got != bystander {
			t.Errorf("presence of %s crossed a block", got)
		}
		for _, want := range []string{c.from, bystander} {
			if got := next(conns[bystander]); got != want {
				t.Errorf("bystander got presence of %s, want %s", got, want)
			}
			if got := next(conns[c.from]); got != want {
				t.Errorf("sender got presence of %s, want %s", got, want)
			}
		}
	}

	// Lifted: the reload that follows brings presence back.
	blocks.set(blocker, blocked, false)
	nc.Publish(subjects.UserSubscription(blocker), nil)
	nc.Flush()
	deadline := time.Now().Add(3 * time.Second)
	for {
		gw.mu.RLock()
		var n int
		for _, c := range gw.userClients[blocker] {
			n += len(c.blocked)
		}
		gw.mu.RUnlock()
		if n == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("block set never reloaded")
		}
		time.Sleep(20 * time.Millisecond)
	}
	publish(blocked)
	if got := next(conns[blocker]); got != blocked {
		t.Errorf("after unblock, got presence of %s, want %s", got, blocked)
	}

	// Blocked again while connected: the reload replaces the presence the
	// client holds with offline, without status text.
	blocks.set(blocker, blocked, true)
	nc.Publish(subjects.UserSubscription(blocker), nil)
	nc.Flush()
	p := readEvent(t, conns[blocker]).GetPresenceUpdate()
	if p.GetUserId() != blocked || p.GetStatus() != v1.PresenceStatus_PRESENCE_STATUS_OFFLINE || p.GetStatusText() != "" {
		t.Errorf("on block, got presence %v, want %s offline", p, blocked)
	}
}
