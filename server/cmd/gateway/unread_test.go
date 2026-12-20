package main

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
)

// unopenedStates has one read state; every other channel starts at a time.
type unopenedStates struct {
	fixedReadStates
	start time.Time
	err   error
	asked chan []string
}

func (s *unopenedStates) UnreadStarts(_ context.Context, _ string, channelIDs []string) (map[string]time.Time, error) {
	if s.asked != nil {
		s.asked <- channelIDs
	}
	starts := make(map[string]time.Time)
	for _, id := range channelIDs {
		starts[id] = s.start
	}
	return starts, s.err
}

// afterMessages answers only for channels counted from the expected place.
type afterMessages struct {
	mockMessageStoreGW
	after map[string]string
}

func (m *afterMessages) UnreadAfter(ctx context.Context, channelID, after, userID string) (models.Unread, error) {
	if m.after[channelID] != after {
		return models.Unread{}, errors.New("counted from " + after)
	}
	return m.mockMessageStoreGW.UnreadAfter(ctx, channelID, after, userID)
}

func nextReadState(t *testing.T, read func() *v1.GatewayEnvelope) *v1.ReadState {
	t.Helper()
	var event v1.Event
	if err := proto.Unmarshal(read().Payload, &event); err != nil {
		t.Fatal(err)
	}
	if event.Type != v1.EventType_EVENT_TYPE_READ_STATE_UPDATE {
		t.Fatalf("got %v", event.Type)
	}
	return event.GetReadStateUpdate()
}

// What is unread in channels never opened follows READY, counted from where
// the store says, by the same rules.
func TestUnopenedChannelsFollowReady(t *testing.T) {
	userID, serverID := models.NewID(), models.NewID()
	opened, plain, mentioned, quiet, dm := models.NewID(), models.NewID(), models.NewID(), models.NewID(), models.NewID()
	srv, _, gw, mock := setupGatewayTest(t, userID, []string{opened, plain, mentioned, quiet, dm})
	mock.userServers[userID] = []string{serverID}
	mock.channelServers = map[string]string{opened: serverID, plain: serverID, mentioned: serverID, quiet: serverID, dm: ""}
	start := time.Now()
	gw.readStateStore = &unopenedStates{fixedReadStates: fixedReadStates{channelIDs: []string{opened}}, start: start}
	from := models.FirstIDAt(start)
	gw.messageStore = &afterMessages{
		after: map[string]string{opened: "m", plain: from, mentioned: from, quiet: from, dm: from},
		mockMessageStoreGW: mockMessageStoreGW{unread: map[string]models.Unread{
			opened:    {Count: 1},
			plain:     {Count: 4},
			mentioned: {Count: 3, Mentions: []models.UnreadMention{{Direct: true}, {Everyone: true}}},
			dm:        {Count: 2},
		}},
	}

	conn := dialWS(t, srv, userID)
	read := func() *v1.GatewayEnvelope { return readEnvelope(t, conn) }
	var ready struct {
		ReadStates []struct {
			ChannelID string `json:"channel_id"`
		} `json:"read_states"`
	}
	if err := json.Unmarshal(read().Payload, &ready); err != nil {
		t.Fatal(err)
	}
	if len(ready.ReadStates) != 1 || ready.ReadStates[0].ChannelID != opened {
		t.Errorf("READY read states = %v, want the opened channel", ready.ReadStates)
	}

	want := map[string][2]int32{plain: {4, 0}, mentioned: {3, 2}, dm: {2, 2}}
	for range 3 {
		rs := nextReadState(t, read)
		n, ok := want[rs.ChannelId]
		if !ok || rs.LastReadMessageId != "" || rs.UnreadCount != n[0] || rs.MentionCount == nil || *rs.MentionCount != n[1] {
			t.Errorf("got %v, want unread and mentions of %v", rs, want)
		}
		delete(want, rs.ChannelId)
	}
	// Nothing about the quiet channel: the next thing heard is this.
	gw.mu.RLock()
	client := gw.userClients[userID][0]
	gw.mu.RUnlock()
	time.Sleep(50 * time.Millisecond)
	gw.sendIfConnected(client, []byte{})
	if env := read(); len(env.Payload) != 0 {
		t.Errorf("heard more: %v", env)
	}
}

// Only channels the user can see are asked about, and one they lose while
// being counted isn't reported.
func TestUnopenedChannelsNeedAccess(t *testing.T) {
	userID := models.NewID()
	open, hidden := models.NewID(), models.NewID()
	srv, _, gw, _ := setupGatewayTest(t, userID, []string{open})
	states := &unopenedStates{asked: make(chan []string, 1)}
	gw.readStateStore = states
	gw.messageStore = &mockMessageStoreGW{unread: map[string]models.Unread{open: {Count: 1}, hidden: {Count: 1}}}
	conn := dialWS(t, srv, userID)
	readEnvelope(t, conn) // READY
	if got := <-states.asked; len(got) != 1 || got[0] != open {
		t.Errorf("asked about %v, want %v", got, open)
	}
	if rs := nextReadState(t, func() *v1.GatewayEnvelope { return readEnvelope(t, conn) }); rs.ChannelId != open {
		t.Errorf("got %v", rs)
	}

	gw.mu.RLock()
	client := gw.userClients[userID][0]
	gw.mu.RUnlock()
	states.asked = nil
	gw.sendUnopened(t.Context(), client, gw.newUnreadCounter(t.Context(), userID, nil, nil, nil), []string{hidden, open})
	if rs := nextReadState(t, func() *v1.GatewayEnvelope { return readEnvelope(t, conn) }); rs.ChannelId != open {
		t.Errorf("told about a channel without access: %v", rs)
	}
}

// More of them than the send buffer holds must not close the connection.
func TestUnopenedChannelsDoNotFillTheBuffer(t *testing.T) {
	userID := models.NewID()
	channels := make([]string, 4*sendBufSize)
	unread := make(map[string]models.Unread)
	for i := range channels {
		channels[i] = models.NewID()
		unread[channels[i]] = models.Unread{Count: 1}
	}
	srv, _, gw, _ := setupGatewayTest(t, userID, channels)
	gw.readStateStore = &unopenedStates{}
	gw.messageStore = &mockMessageStoreGW{unread: unread}
	conn := dialWS(t, srv, userID)
	conn.SetReadLimit(1 << 20)
	readEnvelope(t, conn) // READY
	told := make(map[string]bool)
	for range channels {
		told[nextReadState(t, func() *v1.GatewayEnvelope { return readEnvelope(t, conn) }).ChannelId] = true
	}
	if len(told) != len(channels) {
		t.Errorf("told about %d channels, want %d", len(told), len(channels))
	}
}

// READY and the connection don't depend on it, as on a database that hasn't
// been migrated yet.
func TestUnopenedChannelsFailureKeepsConnection(t *testing.T) {
	userID := models.NewID()
	srv, _, gw, _ := setupGatewayTest(t, userID, []string{models.NewID()})
	states := &unopenedStates{err: errors.New("no such table"), asked: make(chan []string, 1)}
	gw.readStateStore = states
	conn := dialWS(t, srv, userID)
	readEnvelope(t, conn) // READY
	<-states.asked
	gw.mu.RLock()
	client := gw.userClients[userID][0]
	gw.mu.RUnlock()
	gw.sendIfConnected(client, []byte{})
	readEnvelope(t, conn)
}
