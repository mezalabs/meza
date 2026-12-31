package main

import (
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/nats-io/nats.go"
	"google.golang.org/protobuf/proto"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/subjects"
)

func readEvent(t *testing.T, conn *websocket.Conn) *v1.Event {
	t.Helper()
	env := readEnvelope(t, conn)
	if env.Op != v1.GatewayOpCode_GATEWAY_OP_EVENT {
		t.Fatalf("op = %v, want EVENT", env.Op)
	}
	var e v1.Event
	if err := proto.Unmarshal(env.Payload, &e); err != nil {
		t.Fatal(err)
	}
	return &e
}

func publishEvent(t *testing.T, nc *nats.Conn, subject string, e *v1.Event) {
	t.Helper()
	data, err := proto.Marshal(e)
	if err != nil {
		t.Fatal(err)
	}
	if strings.HasPrefix(subject, subjects.ServerChannel("")) {
		data = subjects.EncodeServerChannelEvent(data, "")
	}
	if err := nc.Publish(subject, data); err != nil {
		t.Fatal(err)
	}
	nc.Flush()
}

// visibilityTest is a server with two members, one of whom can't see hidden, a
// channel, nor mods, a category.
type visibilityTest struct {
	nc                    *nats.Conn
	gw                    *Gateway
	mock                  *mockChatStoreGW
	serverID, sees, blind string // the server and its members
	open, hidden, mods    string // two channels, one category
	seesConn, blindConn   *websocket.Conn
}

func newVisibilityTest(t *testing.T) *visibilityTest {
	t.Helper()
	v := &visibilityTest{
		serverID: models.NewID(), sees: models.NewID(), blind: models.NewID(),
		open: models.NewID(), hidden: models.NewID(), mods: models.NewID(),
	}
	srv, nc, gw, mock := setupGatewayTest(t, v.sees, []string{v.open, v.hidden})
	v.nc, v.gw, v.mock = nc, gw, mock
	mock.set(func() {
		mock.channels[v.blind] = []string{v.open}
		mock.categories = map[string][]string{v.sees: {v.mods}}
		for _, u := range []string{v.sees, v.blind} {
			mock.userServers[u] = []string{v.serverID}
		}
		mock.channelServers = map[string]string{v.open: v.serverID, v.hidden: v.serverID}
		mock.chans[v.open] = &models.Channel{ID: v.open, ServerID: v.serverID, Name: "open"}
		mock.chans[v.hidden] = &models.Channel{ID: v.hidden, ServerID: v.serverID, Name: "hidden"}
		mock.groups = map[string]*models.ChannelGroup{v.mods: {ID: v.mods, ServerID: v.serverID, Name: "mods"}}
	})
	v.seesConn, v.blindConn = dialWS(t, srv, v.sees), dialWS(t, srv, v.blind)
	readEnvelope(t, v.seesConn) // READY
	readEnvelope(t, v.blindConn)
	return v
}

// No event names a channel or category to a member who can't see it.
func TestServerEventsReachOnlyWhoCanSeeTheChannel(t *testing.T) {
	v := newVisibilityTest(t)
	channel, role := subjects.ServerChannel(v.serverID), subjects.ServerRole(v.serverID)
	everyone := &v1.Event{Payload: &v1.Event_PermissionsUpdated{PermissionsUpdated: &v1.PermissionsUpdatedEvent{ServerId: v.serverID}}}
	group, member := subjects.ServerChannelGroup(v.serverID), subjects.ServerMember(v.serverID)
	for name, c := range map[string]struct {
		subject string
		event   *v1.Event
	}{
		"channel create":           {channel, &v1.Event{Payload: &v1.Event_ChannelCreate{ChannelCreate: &v1.Channel{Id: v.hidden}}}},
		"channel update":           {channel, &v1.Event{Payload: &v1.Event_ChannelUpdate{ChannelUpdate: &v1.Channel{Id: v.hidden, Name: "secret"}}}},
		"channel delete":           {channel, &v1.Event{Payload: &v1.Event_ChannelDelete{ChannelDelete: &v1.ChannelDeleteEvent{ChannelId: v.hidden}}}},
		"member add":               {channel, &v1.Event{Payload: &v1.Event_ChannelMemberAdd{ChannelMemberAdd: &v1.ChannelMemberEvent{ChannelId: v.hidden}}}},
		"member remove":            {channel, &v1.Event{Payload: &v1.Event_ChannelMemberRemove{ChannelMemberRemove: &v1.ChannelMemberEvent{ChannelId: v.hidden}}}},
		"category create":          {group, &v1.Event{Payload: &v1.Event_ChannelGroupCreate{ChannelGroupCreate: &v1.ChannelGroup{Id: v.mods}}}},
		"category update":          {group, &v1.Event{Payload: &v1.Event_ChannelGroupUpdate{ChannelGroupUpdate: &v1.ChannelGroup{Id: v.mods}}}},
		"category delete":          {group, &v1.Event{Payload: &v1.Event_ChannelGroupDelete{ChannelGroupDelete: &v1.ChannelGroupDeleteEvent{ChannelGroupId: v.mods}}}},
		"override update":          {role, &v1.Event{Payload: &v1.Event_PermissionOverrideUpdate{PermissionOverrideUpdate: &v1.PermissionOverrideUpdateEvent{Override: &v1.PermissionOverride{TargetId: v.hidden}}}}},
		"category override update": {role, &v1.Event{Payload: &v1.Event_PermissionOverrideUpdate{PermissionOverrideUpdate: &v1.PermissionOverrideUpdateEvent{Override: &v1.PermissionOverride{TargetId: v.mods}}}}},
		"override delete":          {role, &v1.Event{Payload: &v1.Event_PermissionOverrideDelete{PermissionOverrideDelete: &v1.PermissionOverrideDeleteEvent{TargetId: v.hidden}}}},
		"key request":              {member, &v1.Event{Payload: &v1.Event_KeyRequest{KeyRequest: &v1.KeyRequestEvent{ChannelId: v.hidden}}}},
	} {
		t.Run(name, func(t *testing.T) {
			publishEvent(t, v.nc, c.subject, c.event)
			if got := readEvent(t, v.seesConn); eventTarget(got) != eventTarget(c.event) {
				t.Errorf("event = %v, want %v", got, c.event)
			}
			// The next event the other member gets is one for everyone.
			publishEvent(t, v.nc, c.subject, everyone)
			for _, conn := range []*websocket.Conn{v.seesConn, v.blindConn} {
				if got := readEvent(t, conn); got.GetPermissionsUpdated() == nil {
					t.Errorf("event = %v, want only the one for everyone", got)
				}
			}
		})
	}

	// So does one about a channel they can see.
	publishEvent(t, v.nc, channel, &v1.Event{Payload: &v1.Event_ChannelUpdate{ChannelUpdate: &v1.Channel{Id: v.open}}})
	for _, conn := range []*websocket.Conn{v.seesConn, v.blindConn} {
		if got := readEvent(t, conn); got.GetChannelUpdate().GetId() != v.open {
			t.Errorf("event = %v, want the channel update", got)
		}
	}
}

// A member is told, once, of the channels and categories they gain and lose;
// nobody else is.
func TestMembersAreToldWhatTheyGainAndLose(t *testing.T) {
	v := newVisibilityTest(t)
	v.mock.set(func() {
		v.mock.channels[v.blind] = []string{v.open, v.hidden}
		v.mock.categories[v.blind] = []string{v.mods}
	})
	publishSignal(t, v.nc, subjects.ServerAccess(v.serverID))
	if g := readEvent(t, v.blindConn).GetChannelGroupCreate(); g.GetId() != v.mods || g.GetName() != "mods" {
		t.Errorf("category create = %v, want mods", g)
	}
	if c := readEvent(t, v.blindConn).GetChannelCreate(); c.GetId() != v.hidden || c.GetName() != "hidden" || c.GetServerId() != v.serverID {
		t.Errorf("channel create = %v, want hidden", c)
	}
	for _, subject := range []string{subjects.ServerAccess(v.serverID), subjects.UserSubscription(v.blind)} {
		publishSignal(t, v.nc, subject)
		time.Sleep(2 * refreshDebounceDelay)
		expectNoEvent(t, v.blindConn, "nothing changed since")
	}

	v.mock.set(func() {
		v.mock.channels[v.blind] = []string{v.open}
		v.mock.categories[v.blind] = nil
	})
	publishSignal(t, v.nc, subjects.UserSubscription(v.blind))
	if g := readEvent(t, v.blindConn).GetChannelGroupDelete(); g.GetChannelGroupId() != v.mods || g.GetServerId() != v.serverID {
		t.Errorf("category delete = %v, want mods", g)
	}
	if c := readEvent(t, v.blindConn).GetChannelDelete(); c.GetChannelId() != v.hidden || c.GetServerId() != v.serverID {
		t.Errorf("channel delete = %v, want hidden", c)
	}
	expectNoEvent(t, v.seesConn, "nothing changed for them")
}

// A failed reload unsubscribes a client without telling it that it lost
// anything. What did change meanwhile it is told on recovery, and no more.
func TestFailedReloadIsNotALoss(t *testing.T) {
	for name, subject := range map[string]func(v *visibilityTest) string{
		"server": func(v *visibilityTest) string { return subjects.ServerAccess(v.serverID) },
		"user":   func(v *visibilityTest) string { return subjects.UserSubscription(v.sees) },
	} {
		t.Run(name, func(t *testing.T) {
			v := newVisibilityTest(t)
			// Blocks, read first on a user's reload, fail with the rest.
			v.mock.set(func() { v.mock.down = true })
			publishSignal(t, v.nc, subject(v))
			waitForChannel(t, v.gw, v.hidden, false)
			expectNoEvent(t, v.seesConn, "the reload failed")

			v.mock.set(func() {
				v.mock.channels[v.sees] = []string{v.open}
				v.mock.down = false
			})
			if c := readEvent(t, v.seesConn).GetChannelDelete(); c.GetChannelId() != v.hidden {
				t.Errorf("channel delete = %v, want hidden", c)
			}
			expectNoEvent(t, v.seesConn, "open was there all along")
		})
	}
}

// If the gained channel can't be read, the client hears of it later.
func TestGainedChannelIsRetried(t *testing.T) {
	v := newVisibilityTest(t)
	v.mock.set(func() {
		v.mock.channels[v.blind] = []string{v.open, v.hidden}
		v.mock.detailsDown = true
	})
	publishSignal(t, v.nc, subjects.ServerAccess(v.serverID))
	time.Sleep(2 * refreshDebounceDelay)
	expectNoEvent(t, v.blindConn, "the channel could not be read")
	v.mock.set(func() { v.mock.detailsDown = false })
	if c := readEvent(t, v.blindConn).GetChannelCreate(); c.GetId() != v.hidden {
		t.Errorf("channel create = %v, want hidden", c)
	}
}

// Joining and leaving a server say nothing about its channels: the client
// fetches or drops them all.
func TestJoiningAndLeavingAreSilent(t *testing.T) {
	v := newVisibilityTest(t)
	joined, channel := models.NewID(), models.NewID()
	v.mock.set(func() {
		v.mock.userServers[v.blind] = []string{v.serverID, joined}
		v.mock.channelServers[channel] = joined
		v.mock.channels[v.blind] = []string{v.open, channel}
		v.mock.chans[channel] = &models.Channel{ID: channel, ServerID: joined}
	})
	publishSignal(t, v.nc, subjects.UserSubscription(v.blind))
	waitForChannel(t, v.gw, channel, true)
	expectNoEvent(t, v.blindConn, "joined a server")

	v.mock.set(func() {
		v.mock.userServers[v.blind] = []string{v.serverID}
		v.mock.channels[v.blind] = []string{v.open}
	})
	publishSignal(t, v.nc, subjects.UserSubscription(v.blind))
	waitForChannel(t, v.gw, channel, false)
	expectNoEvent(t, v.blindConn, "left it")
}

// One event per channel would overflow the send buffer of a member who gains
// or loses hundreds at once, and disconnect them.
func TestManyChangesAreOneSignal(t *testing.T) {
	v := newVisibilityTest(t)
	var many []string
	for range 2 * sendBufSize {
		many = append(many, models.NewID())
	}
	v.mock.set(func() {
		for _, id := range many {
			v.mock.channelServers[id] = v.serverID
			v.mock.chans[id] = &models.Channel{ID: id, ServerID: v.serverID}
		}
	})
	for _, channels := range [][]string{append(slices.Clone(many), v.open), {v.open}} {
		v.mock.set(func() { v.mock.channels[v.blind] = channels })
		publishSignal(t, v.nc, subjects.ServerAccess(v.serverID))
		if p := readEvent(t, v.blindConn).GetPermissionsUpdated(); p.GetServerId() != v.serverID {
			t.Errorf("event = %v, want one permissions update", p)
		}
		expectNoEvent(t, v.blindConn, "only one signal")
	}
}

// Every member hears that the server was deleted, even of channels they
// couldn't see, and then gets nothing more from it: not a delete for each
// channel, nor its events.
func TestServerDeleteReachesEveryMemberAndUnsubscribes(t *testing.T) {
	// The store still lists the server: dropping it needs no reload.
	v := newVisibilityTest(t)
	publishEvent(t, v.nc, subjects.ServerMeta(v.serverID), &v1.Event{
		Type:    v1.EventType_EVENT_TYPE_SERVER_DELETE,
		Payload: &v1.Event_ServerDelete{ServerDelete: &v1.ServerDeleteEvent{ServerId: v.serverID}},
	})
	for _, conn := range []*websocket.Conn{v.seesConn, v.blindConn} {
		if got := readEvent(t, conn).GetServerDelete(); got.GetServerId() != v.serverID {
			t.Fatalf("event = %v, want the server delete", got)
		}
	}
	time.Sleep(2 * refreshDebounceDelay)
	for _, conn := range []*websocket.Conn{v.seesConn, v.blindConn} {
		expectNoEvent(t, conn, "it already dropped the server's channels")
	}
	v.gw.mu.RLock()
	left := len(v.gw.serverClients[v.serverID])
	channels := len(v.gw.channelClients[v.open])
	v.gw.mu.RUnlock()
	if left != 0 || channels != 0 {
		t.Errorf("%d clients still indexed under the deleted server, %d under its channel", left, channels)
	}
	publishEvent(t, v.nc, subjects.ServerChannel(v.serverID), &v1.Event{Payload: &v1.Event_ChannelUpdate{ChannelUpdate: &v1.Channel{Id: v.open}}})
	for _, conn := range []*websocket.Conn{v.seesConn, v.blindConn} {
		expectNoEvent(t, conn, "unsubscribed from the deleted server")
	}

	// A reload that read the server before it was deleted, finishing late,
	// doesn't put it back.
	v.gw.mu.RLock()
	client := v.gw.userClients[v.sees][0]
	before := v.gw.deletedServers[v.serverID].seq - 1
	v.gw.mu.RUnlock()
	v.gw.setServers(client, before, []string{v.serverID})
	v.gw.setAllChannels(client, before, map[string]string{v.open: v.serverID}, nil)
	v.gw.mu.RLock()
	defer v.gw.mu.RUnlock()
	if len(client.Servers) != 0 || len(v.gw.serverClients[v.serverID]) != 0 || len(client.Channels) != 0 {
		t.Errorf("a stale reload brought back the deleted server: servers %v, channels %v", client.Servers, client.Channels)
	}
}
