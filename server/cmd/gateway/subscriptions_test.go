package main

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/nats-io/nats.go"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/subjects"
)

func publishSignal(t *testing.T, nc *nats.Conn, subject string) {
	t.Helper()
	if err := nc.Publish(subject, nil); err != nil {
		t.Fatalf("publish %s: %v", subject, err)
	}
	if err := nc.Flush(); err != nil {
		t.Fatalf("flush: %v", err)
	}
}

func (m *mockChatStoreGW) set(change func()) {
	m.mu.Lock()
	defer m.mu.Unlock()
	change()
}

// A failed reload drops what it was to check, keeps the connection and the
// rest of its subscriptions, and recovers by itself.
func TestFailedReloadFailsClosed(t *testing.T) {
	userID, serverA, serverB := models.NewID(), models.NewID(), models.NewID()
	a, b, dm := models.NewID(), models.NewID(), models.NewID()
	srv, nc, gw, mock := setupGatewayTest(t, userID, []string{a, b, dm})
	mock.set(func() {
		mock.userServers[userID] = []string{serverA, serverB}
		mock.channelServers = map[string]string{a: serverA, b: serverB, dm: ""}
	})
	conn := dialWS(t, srv, userID)
	readEnvelope(t, conn) // READY

	mock.set(func() { mock.down = true })
	publishSignal(t, nc, subjects.ServerAccess(serverA))
	waitForChannel(t, gw, a, false)
	// Another server's channels and DMs were not in question.
	waitForChannel(t, gw, b, true)
	waitForChannel(t, gw, dm, true)

	publishSignal(t, nc, subjects.UserSubscription(userID))
	waitForChannel(t, gw, b, false)
	waitForChannel(t, gw, dm, false)
	expectNoEvent(t, conn, "the connection stays up")

	mock.set(func() { mock.down = false })
	for _, ch := range []string{a, b, dm} {
		waitForChannel(t, gw, ch, true)
	}
}

// Turned away at connect, the client reconnects; it must not stay registered.
func TestFailedLoadAtConnectClosesAndUnregisters(t *testing.T) {
	userID := models.NewID()
	srv, _, gw, mock := setupGatewayTest(t, userID, []string{models.NewID()})
	mock.set(func() {
		mock.userServers[userID] = []string{models.NewID()}
		mock.down = true
	})
	conn := dialWS(t, srv, userID)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, _, err := conn.Read(ctx); websocket.CloseStatus(err) != websocket.StatusInternalError {
		t.Errorf("err = %v, want close status InternalError", err)
	}
	waitFor(t, 5*time.Second, "client removal", func() bool { return userClientCount(gw, userID) == 0 })
	gw.mu.RLock()
	defer gw.mu.RUnlock()
	if len(gw.serverClients) != 0 || len(gw.channelClients) != 0 {
		t.Error("the client is still indexed")
	}
}

type fixedReadStates struct {
	mockReadStateStoreGW
	channelIDs []string
}

func (s *fixedReadStates) GetReadStates(context.Context, string) ([]models.ReadState, error) {
	var out []models.ReadState
	for _, ch := range s.channelIDs {
		out = append(out, models.ReadState{ChannelID: ch, LastReadMessageID: "m"})
	}
	return out, nil
}

// READY has no read state, so no unread count, for a channel the user can't
// see any more.
func TestReadyLeavesOutHiddenReadStates(t *testing.T) {
	userID, open, hidden := models.NewID(), models.NewID(), models.NewID()
	srv, _, gw, _ := setupGatewayTest(t, userID, []string{open})
	gw.readStateStore = &fixedReadStates{channelIDs: []string{hidden, open}}
	conn := dialWS(t, srv, userID)
	var ready struct {
		ReadStates []struct {
			ChannelID string `json:"channel_id"`
		} `json:"read_states"`
	}
	if err := json.Unmarshal(readEnvelope(t, conn).Payload, &ready); err != nil {
		t.Fatal(err)
	}
	if len(ready.ReadStates) != 1 || ready.ReadStates[0].ChannelID != open {
		t.Errorf("read_states = %v, want only the open channel", ready.ReadStates)
	}
}

// READY says how many unread messages mention the user, by their roles and
// settings, so that mentions from while they were away are known.
func TestReadyCountsMentions(t *testing.T) {
	userID, serverID := models.NewID(), models.NewID()
	direct, quiet, plain, dm := models.NewID(), models.NewID(), models.NewID(), models.NewID()
	channels := []string{direct, quiet, plain, dm}
	srv, _, gw, mock := setupGatewayTest(t, userID, channels)
	mock.userServers[userID] = []string{serverID}
	mock.channelServers = map[string]string{direct: serverID, quiet: serverID, plain: serverID, dm: ""}
	mock.chans[quiet] = &models.Channel{ID: quiet, ServerID: serverID, ChannelGroupID: "muted-category"}
	mock.chans[direct] = &models.Channel{ID: direct, ServerID: serverID}
	gw.readStateStore = &fixedReadStates{channelIDs: channels}
	everyone := models.UnreadMention{Everyone: true}
	gw.messageStore = &mockMessageStoreGW{unread: map[string]models.Unread{
		direct: {Count: 5, Mentions: []models.UnreadMention{{Direct: true}, everyone}},
		quiet:  {Count: 3, Mentions: []models.UnreadMention{{Direct: true}, everyone}},
		plain:  {Count: 4},
		dm:     {Count: 2},
	}}
	prefs := &mockPrefsGW{prefs: []*models.NotificationPreference{
		{ScopeType: models.NotifyScopeCategory, ScopeID: "muted-category", Muted: true},
	}}
	gw.prefStore = prefs
	var places map[string]map[string][]string

	ready := func() map[string]*int32 {
		t.Helper()
		var payload struct {
			ReadStates []struct {
				ChannelID    string `json:"channel_id"`
				MentionCount *int32 `json:"mention_count"`
			} `json:"read_states"`
			ServerChannels map[string]map[string][]string `json:"server_channels"`
		}
		if err := json.Unmarshal(readEnvelope(t, dialWS(t, srv, userID)).Payload, &payload); err != nil {
			t.Fatal(err)
		}
		places = payload.ServerChannels
		got := map[string]*int32{}
		for _, rs := range payload.ReadStates {
			got[rs.ChannelID] = rs.MentionCount
		}
		return got
	}
	got := ready()
	for ch, want := range map[string]int32{direct: 2, quiet: 1, plain: 0, dm: 2} {
		if n := got[ch]; n == nil || *n != want {
			t.Errorf("mention_count of %s = %v, want %d", ch, n, want)
		}
	}

	// Where the channels are, for a client that hasn't loaded the server.
	if got := places[serverID]; len(places) != 1 || len(got[""]) != 2 || !slices.Equal(got["muted-category"], []string{quiet}) {
		t.Errorf("server_channels = %v", places)
	}

	// Unknown is left out, not sent as zero.
	prefs.err = errors.New("postgres is down")
	got = ready()
	if got[direct] != nil || got[dm] != nil {
		t.Error("settings unknown: mention_count sent anyway")
	}
	if n := got[plain]; n == nil || *n != 0 {
		t.Error("no message mentions anyone: want mention_count 0")
	}
}

// heldAccess holds the first answer, already read, until release is closed.
type heldAccess struct {
	channelAccess
	held          atomic.Bool
	read, release chan struct{}
}

func (h *heldAccess) AccessibleChannels(ctx context.Context, userIDs []string, serverID string) (channels, categories map[string]map[string]string, err error) {
	channels, categories, err = h.channelAccess.AccessibleChannels(ctx, userIDs, serverID)
	if h.held.CompareAndSwap(false, true) {
		close(h.read)
		<-h.release
	}
	return channels, categories, err
}

// A change signalled after a connecting client's channels were read, but
// before they were applied, still reaches it.
func TestChangeWhileConnectingIsNotMissed(t *testing.T) {
	for name, subject := range map[string]func(userID, serverID string) string{
		"server": func(_, serverID string) string { return subjects.ServerAccess(serverID) },
		"user":   func(userID, _ string) string { return subjects.UserSubscription(userID) },
	} {
		t.Run(name, func(t *testing.T) {
			userID, serverID := models.NewID(), models.NewID()
			open, hidden := models.NewID(), models.NewID()
			srv, nc, gw, mock := setupGatewayTest(t, userID, []string{open, hidden})
			mock.set(func() { mock.userServers[userID] = []string{serverID} })
			held := &heldAccess{channelAccess: mock, read: make(chan struct{}), release: make(chan struct{})}
			gw.access = held

			conn := dialWS(t, srv, userID)
			<-held.read
			mock.set(func() { mock.channels[userID] = []string{open} })
			publishSignal(t, nc, subject(userID, serverID))
			time.Sleep(2 * refreshDebounceDelay) // the reload overtakes the first load
			close(held.release)
			readEnvelope(t, conn) // READY

			waitForChannel(t, gw, open, true)
			waitForChannel(t, gw, hidden, false)
		})
	}
}

// Signals sent while the gateway was cut off from NATS are lost, so it
// reloads every client once it is back, servers joined meanwhile included.
func TestReconnectReloads(t *testing.T) {
	userID, serverID := models.NewID(), models.NewID()
	hidden, joined := models.NewID(), models.NewID()
	srv, nc, gw, mock := setupGatewayTest(t, userID, []string{hidden})
	conn := dialWS(t, srv, userID)
	readEnvelope(t, conn) // READY

	mock.set(func() {
		mock.channels[userID] = []string{joined}
		mock.userServers[userID] = []string{serverID}
	})
	if err := nc.ForceReconnect(); err != nil {
		t.Fatal(err)
	}
	waitForChannel(t, gw, hidden, false)
	waitForChannel(t, gw, joined, true)
	gw.mu.RLock()
	defer gw.mu.RUnlock()
	if len(gw.serverClients[serverID]) != 1 {
		t.Error("not subscribed to the server joined meanwhile")
	}
}

// A burst of changes costs one reload for everyone in the server, not one per
// change or per member, and it takes effect for all of them right away.
func TestChangesAreReloadedInOneBatch(t *testing.T) {
	const members = 5
	serverID, hidden := models.NewID(), models.NewID()
	srv, nc, gw, mock := setupGatewayTest(t, models.NewID(), nil)
	var userIDs []string
	for range members {
		userID := models.NewID()
		userIDs = append(userIDs, userID)
		mock.set(func() {
			mock.channels[userID] = []string{hidden}
			mock.userServers[userID] = []string{serverID}
		})
		readEnvelope(t, dialWS(t, srv, userID)) // READY
	}
	var before int
	mock.set(func() {
		before = mock.accessCalls
		for _, u := range userIDs {
			mock.channels[u] = nil
		}
	})
	for range 20 {
		publishSignal(t, nc, subjects.ServerAccess(serverID))
	}
	time.Sleep(4 * refreshDebounceDelay)
	waitForChannel(t, gw, hidden, false)
	// Two if the burst straddles the first run.
	mock.set(func() {
		if n := mock.accessCalls - before; n < 1 || n > 2 {
			t.Errorf("%d reloads for a burst of 20 changes, want 1 or 2", n)
		}
	})
}

// A result read before a newer one must not replace it: that would bring back
// a channel hidden in between.
func TestOlderReloadNeverReplacesNewer(t *testing.T) {
	gw := &Gateway{channelClients: map[string]map[*Client]struct{}{}, serverClients: map[string]map[*Client]struct{}{}}
	c := &Client{Channels: map[string]string{}, refreshed: map[string]uint64{}}
	inS := func(srv string) bool { return srv == "s" }

	gw.setAllChannels(c, 1, map[string]string{"a": "s", "b": "t"}, nil)
	// Reload 3 of server s hid a; user reload 2, read earlier, still has it.
	gw.setChannelsLocked(c, nil, nil, inS)
	c.refreshed["s"] = 3
	gw.setAllChannels(c, 2, map[string]string{"a": "s", "b": "t", "dm": ""}, nil)
	if _, back := c.Channels["a"]; back {
		t.Error("an older user reload brought a hidden channel back")
	}
	if _, ok := c.Channels["dm"]; !ok || len(gw.channelClients["b"]) != 1 {
		t.Errorf("the older user reload lost the rest: %v", c.Channels)
	}
	gw.setAllChannels(c, 5, map[string]string{"b": "t"}, nil)
	gw.setAllChannels(c, 4, map[string]string{"a": "s"}, nil)
	if len(c.Channels) != 1 || len(gw.channelClients) != 1 || len(c.refreshed) != 0 {
		t.Errorf("an older user reload replaced a newer one: %v", c.Channels)
	}
}

func TestRefresher(t *testing.T) {
	var runs atomic.Int64
	started, release := make(chan struct{}, 1), make(chan error)
	r := &refresher{run: func() error {
		runs.Add(1)
		started <- struct{}{}
		return <-release
	}}
	r.request()
	<-started
	r.request() // during a run: one more afterwards, however many ask
	r.request()
	release <- nil
	<-started
	release <- errors.New("down")
	begin := time.Now()
	<-started // retried
	if d := time.Since(begin); d < refreshRetryMin/2 {
		t.Errorf("retried after %v, want a backoff", d)
	}
	release <- nil
	time.Sleep(2 * refreshDebounceDelay)
	if n := runs.Load(); n != 3 {
		t.Errorf("%d runs, want 3", n)
	}
	// A pending run is brought forward, never pushed back.
	r.schedule(time.Minute)
	r.request()
	r.schedule(time.Minute)
	<-started
	release <- nil
	r.request()
	r.stop()
	r.request()
	time.Sleep(2 * refreshDebounceDelay)
	if n := runs.Load(); n != 4 {
		t.Errorf("ran after stop (%d runs)", n)
	}
}

// READY lists the servers the user is in, so a federated client can tell one
// it was removed from, or that was deleted, while it was away; and an empty
// list from none, which an older gateway (no list) is not.
func TestReadyListsServers(t *testing.T) {
	userID, serverID := models.NewID(), models.NewID()
	srv, _, _, mock := setupGatewayTest(t, userID, nil)
	serverIDs := func() []string {
		t.Helper()
		var payload struct {
			ServerIDs []string `json:"server_ids"`
		}
		if err := json.Unmarshal(readEnvelope(t, dialWS(t, srv, userID)).Payload, &payload); err != nil {
			t.Fatal(err)
		}
		if payload.ServerIDs == nil {
			t.Fatal("server_ids missing")
		}
		return payload.ServerIDs
	}
	if got := serverIDs(); len(got) != 0 {
		t.Errorf("server_ids = %v, want none", got)
	}
	mock.set(func() { mock.userServers[userID] = []string{serverID} })
	if got := serverIDs(); !slices.Equal(got, []string{serverID}) {
		t.Errorf("server_ids = %v, want %v", got, []string{serverID})
	}
}
