package main

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/subjects"
	"github.com/mezalabs/meza/internal/testutil"
	"github.com/nats-io/nats.go"
	"google.golang.org/protobuf/proto"
)

// Tests for races between event delivery and connection teardown. Each one
// failed (panic, data race or stuck client) before the fix it covers.

func dialWSDevice(t *testing.T, ctx context.Context, srvURL, userID, deviceID string) (*websocket.Conn, error) {
	t.Helper()
	token, _, err := auth.GenerateTokenPairEd25519(userID, deviceID, testutil.TestEd25519Keys, "", false)
	if err != nil {
		t.Fatalf("generate token: %v", err)
	}
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srvURL, "http")+"/ws", nil)
	if err != nil {
		return nil, err
	}
	payload, _ := json.Marshal(map[string]string{"token": token})
	identify, err := makeEnvelope(v1.GatewayOpCode_GATEWAY_OP_IDENTIFY, payload)
	if err != nil {
		t.Fatalf("make identify envelope: %v", err)
	}
	if err := conn.Write(ctx, websocket.MessageBinary, identify); err != nil {
		conn.CloseNow()
		return nil, err
	}
	return conn, nil
}

func userClientCount(gw *Gateway, userID string) int {
	gw.mu.RLock()
	defer gw.mu.RUnlock()
	return len(gw.userClients[userID])
}

func waitFor(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out after %v waiting for %s", timeout, what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// A per-user NATS callback can still be running when removeClient
// unsubscribes and closes Send: Unsubscribe does not wait for a callback in
// flight. Before the fix its send could hit the closed channel, which panics
// the process. This stress test catches it as a panic or, more often, as a
// data race between the send and the close; how often depends on load.
func TestUserEventDuringDisconnectDoesNotPanic(t *testing.T) {
	userID := models.NewID()
	srv, nc, gw, _ := setupGatewayTest(t, userID, nil)

	stop := make(chan struct{})
	var publisher sync.WaitGroup
	publisher.Add(1)
	go func() {
		defer publisher.Done()
		subject := subjects.UserSubscription(userID)
		for {
			select {
			case <-stop:
				return
			default:
				// Short bursts keep callbacks in flight across each teardown
				// without starving the dials of CPU.
				for i := 0; i < 32; i++ {
					nc.Publish(subject, []byte("forwarded-event"))
				}
				time.Sleep(200 * time.Microsecond)
			}
		}
	}()
	defer func() {
		close(stop)
		publisher.Wait()
	}()

	for i := 0; i < 300; i++ {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		conn, err := dialWSDevice(t, ctx, srv.URL, userID, "device-1")
		if err != nil {
			cancel()
			t.Fatalf("dial %d: %v", i, err)
		}
		conn.Read(ctx) // READY or an event; either way the client is registered
		conn.CloseNow()
		cancel()
		waitFor(t, 5*time.Second, "client removal", func() bool { return userClientCount(gw, userID) == 0 })
	}
}

// gatedChatStore blocks the next AccessibleChannels call once armed, so a test
// can hold a channel refresh between its store I/O and its index update.
type gatedChatStore struct {
	*mockChatStoreGW
	armed   atomic.Bool
	entered chan struct{}
	release chan struct{}
}

func (g *gatedChatStore) AccessibleChannels(ctx context.Context, userIDs []string, serverID string) (channels, categories map[string]map[string]string, err error) {
	if g.armed.CompareAndSwap(true, false) {
		close(g.entered)
		<-g.release
	}
	return g.mockChatStoreGW.AccessibleChannels(ctx, userIDs, serverID)
}

// A refresh whose store reads finish after the client disconnected used to
// put the removed client back into the channel and server indexes. The next
// event on one of its channels then sent on its closed Send channel.
func TestStaleRefreshDoesNotReregisterRemovedClient(t *testing.T) {
	userID := models.NewID()
	channelID := models.NewID()
	joinedID := models.NewID()
	srv, nc, gw, base := setupGatewayTest(t, userID, []string{channelID})
	gated := &gatedChatStore{mockChatStoreGW: base, entered: make(chan struct{}), release: make(chan struct{})}
	gw.access = gated

	conn := dialWS(t, srv, userID)
	readEnvelope(t, conn) // READY

	// The user joins a channel; the gateway is told to refresh.
	base.mu.Lock()
	base.channels[userID] = []string{channelID, joinedID}
	base.mu.Unlock()
	gated.armed.Store(true)
	nc.Publish(subjects.UserSubscription(userID), nil) // refresh signal
	nc.Flush()
	select {
	case <-gated.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("refresh never reached the store")
	}

	conn.Close(websocket.StatusNormalClosure, "bye")
	waitFor(t, 5*time.Second, "client removal", func() bool { return userClientCount(gw, userID) == 0 })

	close(gated.release)

	// Without the fix the held refresh re-indexes the client within
	// milliseconds; watch for it for a full second.
	for deadline := time.Now().Add(time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		gw.mu.RLock()
		stale := len(gw.channelClients[joinedID])
		gw.mu.RUnlock()
		if stale != 0 {
			t.Errorf("removed client is back in the channel index (%d entries)", stale)
			break
		}
	}

	// Deliver to the joined channel: a re-registered client would be sent to
	// on its closed Send channel here.
	nc.Publish(subjects.DeliverChannel(joinedID), []byte("after-disconnect"))
	nc.Flush()
	time.Sleep(100 * time.Millisecond)
}

// Two sockets can share a user and device: tabs in one browser share the
// tokens in localStorage, and a reload or network change can reconnect before
// the old socket's teardown. Closing one of them must not mark the device
// disconnected, nor hide the other from CloseAllConnections.
func TestSecondSocketOnSameDeviceKeepsDeviceConnected(t *testing.T) {
	userID := models.NewID()
	srv, nc, gw, _ := setupGatewayTest(t, userID, nil)

	disconnects := make(chan *nats.Msg, 4)
	if _, err := nc.ChanSubscribe(subjects.DeviceDisconnected(userID), disconnects); err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	nc.Flush()

	first := dialWS(t, srv, userID)
	readEnvelope(t, first)
	second := dialWS(t, srv, userID)
	readEnvelope(t, second)
	waitFor(t, 5*time.Second, "both sockets registered", func() bool { return userClientCount(gw, userID) == 2 })

	first.Close(websocket.StatusNormalClosure, "bye")
	waitFor(t, 5*time.Second, "first socket removal", func() bool { return userClientCount(gw, userID) == 1 })
	nc.Flush()
	select {
	case <-disconnects:
		t.Error("DeviceDisconnected published while another socket for the device is still connected")
	case <-time.After(200 * time.Millisecond):
	}

	gw.CloseAllConnections()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, _, err := second.Read(ctx)
	if got := websocket.CloseStatus(err); got != websocket.StatusGoingAway {
		t.Fatalf("remaining socket after CloseAllConnections: err = %v, want close status GoingAway", err)
	}

	waitFor(t, 5*time.Second, "second socket removal", func() bool { return userClientCount(gw, userID) == 0 })
	select {
	case <-disconnects:
	case <-time.After(2 * time.Second):
		t.Error("no DeviceDisconnected after the device's last socket closed")
	}
}

// readPump checks typing channel membership in client.Channels, which a
// concurrent refresh rewrites. The race detector catches the unlocked read.
func TestTypingDuringRefreshIsRaceFree(t *testing.T) {
	userID := models.NewID()
	channelID := models.NewID()
	srv, nc, _, _ := setupGatewayTest(t, userID, []string{channelID})

	conn := dialWS(t, srv, userID)
	readEnvelope(t, conn) // READY
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { // drain the typing events echoed back on the channel
		for {
			if _, _, err := conn.Read(ctx); err != nil {
				return
			}
		}
	}()

	payload, err := proto.Marshal(&v1.TypingEvent{ChannelId: channelID})
	if err != nil {
		t.Fatalf("marshal typing: %v", err)
	}
	typing, err := makeEnvelope(v1.GatewayOpCode_GATEWAY_OP_TYPING_START, payload)
	if err != nil {
		t.Fatalf("make typing envelope: %v", err)
	}
	for round := 0; round < 4; round++ {
		nc.Publish(subjects.UserSubscription(userID), nil) // refresh after the debounce
		for i := 0; i < 8; i++ {
			if err := conn.Write(ctx, websocket.MessageBinary, typing); err != nil {
				t.Fatalf("write typing: %v", err)
			}
			time.Sleep(30 * time.Millisecond)
		}
	}
}

// gatedReadStateStore holds GetReadStates, which runs after the client is
// registered and before READY is queued.
type gatedReadStateStore struct {
	mockReadStateStoreGW
	entered chan struct{}
	release chan struct{}
}

func (g *gatedReadStateStore) GetReadStates(ctx context.Context, userID string) ([]models.ReadState, error) {
	close(g.entered)
	<-g.release
	return g.mockReadStateStoreGW.GetReadStates(ctx, userID)
}

// The client is registered for fanout before READY is built. If its Send
// buffer fills in that time, the READY send used to block forever: the
// handler never started its pumps or removed the client.
func TestSendBufferFullBeforeReadyRemovesClient(t *testing.T) {
	userID := models.NewID()
	channelID := models.NewID()
	srv, nc, gw, _ := setupGatewayTest(t, userID, []string{channelID})
	gated := &gatedReadStateStore{entered: make(chan struct{}), release: make(chan struct{})}
	gw.readStateStore = gated

	dialWS(t, srv, userID)
	select {
	case <-gated.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("handler never reached GetReadStates")
	}
	for i := 0; i < sendBufSize+10; i++ {
		nc.Publish(subjects.DeliverChannel(channelID), []byte("event"))
	}
	nc.Flush()
	waitFor(t, 5*time.Second, "a full send buffer", func() bool {
		gw.mu.RLock()
		defer gw.mu.RUnlock()
		cs := gw.userClients[userID]
		return len(cs) == 1 && len(cs[0].Send) == cap(cs[0].Send)
	})
	close(gated.release)

	waitFor(t, 10*time.Second, "client removal after a full send buffer", func() bool { return userClientCount(gw, userID) == 0 })
}

// The deterministic half of the test above: a send through sendIfConnected
// after removeClient neither panics nor queues anything.
func TestSendIfConnectedAfterRemoveIsDropped(t *testing.T) {
	userID := models.NewID()
	srv, _, gw, _ := setupGatewayTest(t, userID, nil)

	conn := dialWS(t, srv, userID)
	readEnvelope(t, conn) // READY
	gw.mu.RLock()
	client := gw.userClients[userID][0]
	gw.mu.RUnlock()

	conn.Close(websocket.StatusNormalClosure, "bye")
	waitFor(t, 5*time.Second, "client removal", func() bool { return userClientCount(gw, userID) == 0 })

	gw.sendIfConnected(client, []byte("late"))
	if n := len(client.Send); n != 0 {
		t.Errorf("late send queued %d messages on a removed client", n)
	}
}
