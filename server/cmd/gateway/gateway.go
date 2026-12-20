package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	"github.com/coder/websocket"
	"golang.org/x/sync/errgroup"
	"golang.org/x/time/rate"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
	"github.com/nats-io/nats.go"
	"github.com/prometheus/client_golang/prometheus"
	"google.golang.org/protobuf/proto"
)

const (
	sendBufSize            = 256
	maxMessageSize         = 64 * 1024 // 64KB
	pingInterval           = 30 * time.Second
	heartbeatFlush         = 5 * time.Second
	writeTimeout           = 10 * time.Second
	authTimeout            = 5 * time.Second
	tokenCacheTTL          = 1 * time.Minute
	refreshDebounceDelay   = 150 * time.Millisecond
	unreadCountConcurrency = 10 // max parallel ScyllaDB queries for unread counts
)

// accessRefreshSpread returns how widely to spread the refreshes a
// server-wide access change sets off among n connections, so a big server's
// don't all query at once: about a thousand a second, between one and ten
// seconds.
func accessRefreshSpread(n int) time.Duration {
	return min(max(time.Duration(n)*time.Millisecond, time.Second), 10*time.Second)
}

type Client struct {
	UserID   string
	DeviceID string
	Conn     *websocket.Conn
	Channels []string
	Servers  []string
	Send     chan []byte

	ctx         context.Context // the connection's; canceled when it closes
	cancel      context.CancelFunc
	closeOnce   sync.Once     // guards close(Send)
	rateLimiter *rate.Limiter // per-connection message rate limiter

	// removed is set by removeClient, in the same critical section that
	// closes Send. Guarded by Gateway.mu: whoever holds gw.mu and sees it
	// false may send on Send, and refresh may index the client.
	removed bool

	// Per-user NATS subscription for dynamic channel updates.
	userSub *nats.Subscription

	// Per-client debounce timer for refreshClientChannels.
	refreshMu    sync.Mutex
	refreshTimer *time.Timer // pending refresh, nil once it starts running
	refreshRunMu sync.Mutex  // held for a whole refreshClientChannels

	// Cached internal token (Fix 4: avoid per-message JWT generation).
	tokenMu     sync.Mutex
	cachedToken string
	tokenExpiry time.Time
}

// closeSend safely closes the Send channel exactly once.
func (c *Client) closeSend() {
	c.closeOnce.Do(func() {
		close(c.Send)
	})
}

type Gateway struct {
	ed25519Keys       *auth.Ed25519Keys       // Ed25519 keys for JWT signing/verification
	instanceURL       string                  // This instance's URL for iss claim
	verificationCache *auth.VerificationCache // Caches validated JWT claims to avoid repeated Ed25519 verification
	tokenBlocklist    *auth.TokenBlocklist    // Redis-backed blocklist for revoked devices
	originPatterns    []string
	chatStore         store.ChatStorer
	readStateStore    store.ReadStateStorer
	messageStore      store.MessageStorer
	chatClient        mezav1connect.ChatServiceClient
	nc                *nats.Conn

	// connections counts open WebSockets, authenticated or not. Only
	// HandleWebSocket changes it. main registers it for /metrics.
	connections prometheus.Gauge

	// mu guards the indexes below, each client's Channels, Servers and
	// removed, and the closing of each client's Send channel. No send may
	// hit a closed Send: other goroutines send only with mu held and only to
	// a client that is indexed or not removed. The connection's own handler
	// goroutine (READY, and readPump's heartbeat ack) sends without mu; that
	// is safe only because removeClient runs on that goroutine, after the
	// pumps exit. Calling removeClient from anywhere else breaks it.
	mu             sync.RWMutex
	userClients    map[string][]*Client            // userID -> every socket of the user; a device may have several (tabs share tokens)
	channelClients map[string]map[*Client]struct{} // channelID -> set of clients
	serverClients  map[string]map[*Client]struct{} // serverID -> set of clients

	heartbeatMu    sync.Mutex
	heartbeatBatch map[string]struct{} // userIDs to flush
}

// memberRoleLister is an optional capability of the chat store: the role IDs
// the user holds in each server they belong to. *store.ChatStore has it.
type memberRoleLister interface {
	ListMemberRoleIDsForUser(ctx context.Context, userID string) (map[string][]string, error)
}

var _ memberRoleLister = (*store.ChatStore)(nil)

// NewGatewayWithOrigins creates a Gateway with pre-parsed origin patterns.
func NewGatewayWithOrigins(chatStore store.ChatStorer, readStateStore store.ReadStateStorer, messageStore store.MessageStorer, chatClient mezav1connect.ChatServiceClient, nc *nats.Conn, origins []string, tokenBlocklist *auth.TokenBlocklist) *Gateway {
	return &Gateway{
		originPatterns: origins,
		tokenBlocklist: tokenBlocklist,
		chatStore:      chatStore,
		readStateStore: readStateStore,
		messageStore:   messageStore,
		chatClient:     chatClient,
		nc:             nc,
		connections: prometheus.NewGauge(prometheus.GaugeOpts{
			Name: "meza_gateway_connections",
			Help: "WebSocket connections currently open on this gateway.",
		}),
		userClients:    make(map[string][]*Client),
		channelClients: make(map[string]map[*Client]struct{}),
		serverClients:  make(map[string]map[*Client]struct{}),
		heartbeatBatch: make(map[string]struct{}),
	}
}

// parseAllowedOrigins splits a comma-separated origin string into a slice.
// Returns []string{"*"} when the input is empty (development default) and
// logs a prominent WARNING so operators notice the wildcard in production.
func parseAllowedOrigins(raw string) []string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		slog.Warn("SECURITY: MEZA_ALLOWED_ORIGINS is not set -- WebSocket origin check defaults to wildcard (\"*\"). Set MEZA_ALLOWED_ORIGINS to restrict allowed origins in production.")
		return []string{"*"}
	}
	parts := strings.Split(raw, ",")
	origins := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p != "" {
			origins = append(origins, p)
		}
	}
	if len(origins) == 0 {
		slog.Warn("SECURITY: MEZA_ALLOWED_ORIGINS is empty after parsing -- WebSocket origin check defaults to wildcard (\"*\"). Set MEZA_ALLOWED_ORIGINS to restrict allowed origins in production.")
		return []string{"*"}
	}
	for _, o := range origins {
		if o == "*" {
			slog.Warn("SECURITY: MEZA_ALLOWED_ORIGINS contains wildcard (\"*\") -- all origins will be accepted. Set explicit origins in production.")
			break
		}
	}
	return origins
}

func (gw *Gateway) Start(ctx context.Context) error {
	// Single wildcard NATS subscription for all channel delivery
	_, err := gw.nc.Subscribe(subjects.DeliverChannelWildcard(), func(msg *nats.Msg) {
		// Subject format: meza.deliver.channel.<channelID>
		parts := strings.Split(msg.Subject, ".")
		if len(parts) < 4 {
			return
		}
		channelID := parts[3]

		envelope, err := makeEnvelope(v1.GatewayOpCode_GATEWAY_OP_EVENT, msg.Data)
		if err != nil {
			slog.Error("marshaling channel event envelope", "err", err)
			return
		}

		gw.mu.RLock()
		clients := gw.channelClients[channelID]
		for client := range clients {
			select {
			case client.Send <- envelope:
			default:
				// Slow consumer — close the connection
				go gw.closeSlowConsumer(client)
			}
		}
		gw.mu.RUnlock()
	})
	if err != nil {
		return fmt.Errorf("subscribe channel wildcard: %w", err)
	}

	// Server-level channel events (channel create/update/delete, channel member add/remove)
	// — fan out to all clients in that server, but scope private channel events to
	// channel members only. Uses 1-byte privacy prefix to avoid full protobuf
	// deserialization.
	_, err = gw.nc.Subscribe(subjects.ServerChannelWildcard(), func(msg *nats.Msg) {
		// Subject format: meza.server.channel.<serverID>
		parts := strings.Split(msg.Subject, ".")
		if len(parts) < 4 {
			return
		}
		serverID := parts[3]

		// Decode privacy prefix without full protobuf deserialization.
		eventData, channelID, err := subjects.DecodeServerChannelEvent(msg.Data)
		if err != nil {
			slog.Error("decoding server channel event", "err", err)
			return
		}

		envelope, err := makeEnvelope(v1.GatewayOpCode_GATEWAY_OP_EVENT, eventData)
		if err != nil {
			slog.Error("marshaling server event envelope", "err", err)
			return
		}

		gw.mu.RLock()
		if channelID != "" {
			// Private channel event — only deliver to clients subscribed to this channel.
			for client := range gw.channelClients[channelID] {
				select {
				case client.Send <- envelope:
				default:
					go gw.closeSlowConsumer(client)
				}
			}
		} else {
			// Public channel event — deliver to all server members.
			for client := range gw.serverClients[serverID] {
				select {
				case client.Send <- envelope:
				default:
					go gw.closeSlowConsumer(client)
				}
			}
		}
		gw.mu.RUnlock()
	})
	if err != nil {
		return fmt.Errorf("subscribe server channel wildcard: %w", err)
	}

	// Server-level broadcast events — member, role, emoji, soundboard, channel group.
	// All use the same pattern: extract serverID from subject, fan out to serverClients.
	serverBroadcastSubjects := []string{
		subjects.ServerMemberWildcard(),
		subjects.ServerRoleWildcard(),
		subjects.ServerEmojiWildcard(),
		subjects.ServerSoundboardWildcard(),
		subjects.ServerChannelGroupWildcard(),
		subjects.ServerMetaWildcard(),
	}
	for _, subject := range serverBroadcastSubjects {
		if err := gw.subscribeServerBroadcast(subject); err != nil {
			return err
		}
	}

	// Channel access in a server may have changed: re-check which channels
	// each of its connections gets live events for, so a channel an override
	// or role change hides stops sending them. Never forwarded to clients.
	_, err = gw.nc.Subscribe(subjects.ServerAccessWildcard(), func(msg *nats.Msg) {
		parts := strings.Split(msg.Subject, ".")
		if len(parts) < 4 {
			return
		}
		serverID := parts[3]
		gw.mu.RLock()
		clients := make([]*Client, 0, len(gw.serverClients[serverID]))
		for client := range gw.serverClients[serverID] {
			clients = append(clients, client)
		}
		gw.mu.RUnlock()
		spread := accessRefreshSpread(len(clients))
		for _, client := range clients {
			delay := refreshDebounceDelay
			if len(clients) > 1 {
				delay += rand.N(spread)
			}
			gw.debouncedRefreshClientChannels(client, delay)
		}
	})
	if err != nil {
		return fmt.Errorf("subscribe server access wildcard: %w", err)
	}

	// Per-user read state events — deliver only to the user's own clients.
	// Uses userClients index for O(1) lookup instead of O(n) full scan.
	_, err = gw.nc.Subscribe(subjects.UserReadStateWildcard(), func(msg *nats.Msg) {
		// Subject format: meza.user.readstate.<userID>
		parts := strings.Split(msg.Subject, ".")
		if len(parts) < 4 {
			return
		}
		userID := parts[3]

		envelope, err := makeEnvelope(v1.GatewayOpCode_GATEWAY_OP_EVENT, msg.Data)
		if err != nil {
			slog.Error("marshaling read state event envelope", "err", err)
			return
		}

		gw.mu.RLock()
		for _, client := range gw.userClients[userID] {
			select {
			case client.Send <- envelope:
			default:
				go gw.closeSlowConsumer(client)
			}
		}
		gw.mu.RUnlock()
	})
	if err != nil {
		return fmt.Errorf("subscribe user read state wildcard: %w", err)
	}

	// Presence update events — fan out to all members of shared servers.
	// Subject format: meza.presence.update.<userID>
	_, err = gw.nc.Subscribe(subjects.PresenceUpdateWildcard(), func(msg *nats.Msg) {
		parts := strings.Split(msg.Subject, ".")
		if len(parts) < 4 {
			return
		}
		userID := parts[3]

		envelope, err := makeEnvelope(v1.GatewayOpCode_GATEWAY_OP_EVENT, msg.Data)
		if err != nil {
			slog.Error("marshaling presence update envelope", "err", err)
			return
		}

		// Find the user's clients to derive which servers they belong to,
		// then fan out to all clients in those servers (deduplicated).
		gw.mu.RLock()
		userCls := gw.userClients[userID]
		if len(userCls) == 0 {
			gw.mu.RUnlock()
			return
		}
		// Collect server IDs from the user's clients.
		serverSet := make(map[string]struct{})
		for _, c := range userCls {
			for _, srvID := range c.Servers {
				serverSet[srvID] = struct{}{}
			}
		}
		// Fan out to all clients in those servers, deduplicated.
		sent := make(map[*Client]struct{})
		for srvID := range serverSet {
			for client := range gw.serverClients[srvID] {
				if _, already := sent[client]; already {
					continue
				}
				sent[client] = struct{}{}
				select {
				case client.Send <- envelope:
				default:
					go gw.closeSlowConsumer(client)
				}
			}
		}
		gw.mu.RUnlock()
	})
	if err != nil {
		return fmt.Errorf("subscribe presence update wildcard: %w", err)
	}

	// User profile update events — fan out to all members of shared servers.
	// Uses the same pattern as presence updates: derive servers from user's clients.
	_, err = gw.nc.Subscribe(subjects.UserUpdateWildcard(), func(msg *nats.Msg) {
		parts := strings.Split(msg.Subject, ".")
		if len(parts) < 4 {
			return
		}
		userID := parts[3]

		envelope, err := makeEnvelope(v1.GatewayOpCode_GATEWAY_OP_EVENT, msg.Data)
		if err != nil {
			slog.Error("marshaling user update envelope", "err", err)
			return
		}

		gw.mu.RLock()
		userCls := gw.userClients[userID]
		if len(userCls) == 0 {
			gw.mu.RUnlock()
			return
		}
		// Collect server IDs from the user's clients.
		serverSet := make(map[string]struct{})
		for _, c := range userCls {
			for _, srvID := range c.Servers {
				serverSet[srvID] = struct{}{}
			}
		}
		// Fan out to all clients in those servers, deduplicated.
		sent := make(map[*Client]struct{})
		for srvID := range serverSet {
			for client := range gw.serverClients[srvID] {
				if _, already := sent[client]; already {
					continue
				}
				sent[client] = struct{}{}
				select {
				case client.Send <- envelope:
				default:
					go gw.closeSlowConsumer(client)
				}
			}
		}
		gw.mu.RUnlock()
	})
	if err != nil {
		return fmt.Errorf("subscribe user update wildcard: %w", err)
	}

	// Start heartbeat flusher
	go gw.heartbeatFlusher(ctx)

	return nil
}

// subscribeServerBroadcast subscribes to a server-level wildcard NATS subject
// and fans out each message to all clients in the corresponding server.
// Subject format is always: meza.server.<entity>.<serverID>.
func (gw *Gateway) subscribeServerBroadcast(subject string) error {
	_, err := gw.nc.Subscribe(subject, func(msg *nats.Msg) {
		parts := strings.Split(msg.Subject, ".")
		if len(parts) < 4 {
			return
		}
		serverID := parts[3]

		envelope, err := makeEnvelope(v1.GatewayOpCode_GATEWAY_OP_EVENT, msg.Data)
		if err != nil {
			slog.Error("marshaling server broadcast envelope", "err", err, "subject", msg.Subject)
			return
		}

		gw.mu.RLock()
		for client := range gw.serverClients[serverID] {
			select {
			case client.Send <- envelope:
			default:
				go gw.closeSlowConsumer(client)
			}
		}
		gw.mu.RUnlock()
	})
	if err != nil {
		return fmt.Errorf("subscribe %s: %w", subject, err)
	}
	return nil
}

func (gw *Gateway) closeSlowConsumer(client *Client) {
	slog.Warn("slow consumer, closing", "user", client.UserID, "device", client.DeviceID)
	client.Conn.Close(websocket.StatusPolicyViolation, "send buffer full")
}

// CloseAllConnections sends a close frame to every connected WebSocket client
// so they can cleanly reconnect to another pod during rolling deployments.
func (gw *Gateway) CloseAllConnections() {
	gw.mu.RLock()
	var clients []*Client
	for _, uc := range gw.userClients {
		clients = append(clients, uc...)
	}
	gw.mu.RUnlock()

	slog.Info("closing all websocket connections", "count", len(clients))
	for _, c := range clients {
		c.Conn.Close(websocket.StatusGoingAway, "server shutting down")
	}
}

func (gw *Gateway) heartbeatFlusher(ctx context.Context) {
	ticker := time.NewTicker(heartbeatFlush)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			gw.heartbeatMu.Lock()
			batch := gw.heartbeatBatch
			gw.heartbeatBatch = make(map[string]struct{})
			gw.heartbeatMu.Unlock()

			for userID := range batch {
				gw.nc.Publish(subjects.PresenceHeartbeat(userID), nil)
			}
		}
	}
}

func (gw *Gateway) HandleWebSocket(w http.ResponseWriter, r *http.Request) {
	// Fix 2: Accept WebSocket first, then authenticate via first message.
	// Fix 3: Use configured origin patterns instead of wildcard.
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		OriginPatterns: gw.originPatterns,
	})
	if err != nil {
		slog.Error("websocket accept", "err", err)
		return
	}
	// Every path out of this handler closes the socket first, whoever started
	// the close, so this pair counts each connection exactly once.
	gw.connections.Inc()
	defer gw.connections.Dec()

	// Perform first-message authentication with a deadline.
	claims, err := gw.authenticateFirstMessage(conn)
	if err != nil {
		slog.Warn("websocket auth failed", "err", err, "remote", r.RemoteAddr)
		conn.Close(websocket.StatusPolicyViolation, "authentication failed")
		return
	}

	// Fresh context — do NOT use r.Context() after upgrade.
	// Fix 1: shared context that both pumps respect.
	ctx, cancel := context.WithCancel(context.Background())

	client := &Client{
		UserID:      claims.UserID,
		DeviceID:    claims.DeviceID,
		Conn:        conn,
		Send:        make(chan []byte, sendBufSize),
		ctx:         ctx,
		cancel:      cancel,
		rateLimiter: rate.NewLimiter(30, 10), // 30 msgs/sec, burst of 10
	}

	// Fetch user's channel IDs
	channelIDs, err := gw.chatStore.GetUserChannels(ctx, claims.UserID)
	if err != nil {
		slog.Error("get user channels", "err", err, "user", claims.UserID)
		conn.Close(websocket.StatusInternalError, "failed to get channels")
		cancel()
		return
	}
	client.Channels = channelIDs

	// Fetch user's servers for server-level event routing
	servers, err := gw.chatStore.ListServers(ctx, claims.UserID)
	if err != nil {
		slog.Error("get user servers", "err", err, "user", claims.UserID)
		conn.Close(websocket.StatusInternalError, "failed to get servers")
		cancel()
		return
	}
	serverIDs := make([]string, len(servers))
	for i, srv := range servers {
		serverIDs[i] = srv.ID
	}
	client.Servers = serverIDs

	// Register client
	gw.addClient(client)

	// Subscribe to per-user subscription signals.
	// Empty payload = refresh signal (channel membership changed) — debounce and refresh.
	// Non-empty payload = forward-to-client event (block/friend/DM) — just forward, no refresh.
	sub, err := gw.nc.Subscribe(subjects.UserSubscription(claims.UserID), func(msg *nats.Msg) {
		if len(msg.Data) > 0 {
			// Forward-only event (block/friend/DM) — send to WebSocket, skip refresh.
			envelope, err := makeEnvelope(v1.GatewayOpCode_GATEWAY_OP_EVENT, msg.Data)
			if err != nil {
				slog.Error("marshaling user subscription event envelope", "err", err)
			} else {
				// Unsubscribe in removeClient does not wait for a callback
				// already running, so this can run after Send is closed.
				gw.sendIfConnected(client, envelope)
			}
			return
		}
		// Empty payload = refresh signal — debounce.
		gw.debouncedRefreshClientChannels(client, refreshDebounceDelay)
	})
	if err != nil {
		slog.Error("subscribe user subscription", "err", err, "user", claims.UserID)
	} else {
		client.userSub = sub
	}

	// Compute read states with unread counts for the READY payload.
	// Parallelized with bounded concurrency to avoid N+1 ScyllaDB queries.
	type readyReadState struct {
		ChannelID         string `json:"channel_id"`
		LastReadMessageID string `json:"last_read_message_id"`
		UnreadCount       int32  `json:"unread_count"`
	}
	var readStates []readyReadState
	if states, err := gw.readStateStore.GetReadStates(ctx, claims.UserID); err != nil {
		slog.Error("get read states for ready", "err", err, "user", claims.UserID)
	} else {
		readStates = make([]readyReadState, len(states))
		// Pre-fill known fields; counts will be filled in parallel.
		for i, rs := range states {
			readStates[i] = readyReadState{
				ChannelID:         rs.ChannelID,
				LastReadMessageID: rs.LastReadMessageID,
			}
		}

		g, gctx := errgroup.WithContext(ctx)
		g.SetLimit(unreadCountConcurrency)
		for i, rs := range states {
			i, rs := i, rs // capture loop variables
			g.Go(func() error {
				count, err := gw.messageStore.CountMessagesAfter(gctx, rs.ChannelID, rs.LastReadMessageID)
				if err != nil {
					slog.Error("count unread for ready", "err", err, "user", claims.UserID, "channel", rs.ChannelID)
					count = 0
				}
				readStates[i].UnreadCount = count
				return nil // don't fail the group; zero is acceptable fallback
			})
		}
		g.Wait()
	}

	// The user's own role IDs per server, so the client can tell when a role
	// mention is for them (notification sounds, badges, desktop notifications)
	// in servers whose member list it has not loaded. Optional: stores that
	// cannot list them leave it out and the client treats role mentions as
	// ordinary messages there.
	var memberRoles map[string][]string
	if lister, ok := gw.chatStore.(memberRoleLister); ok {
		if mr, err := lister.ListMemberRoleIDsForUser(ctx, claims.UserID); err != nil {
			slog.Error("list member roles for ready", "err", err, "user", claims.UserID)
		} else {
			memberRoles = mr
		}
	}

	// Send READY — V1 simplification: payload is JSON text encoded as bytes
	// inside the protobuf envelope (same JSON-in-protobuf pattern as IDENTIFY).
	// Contains { user_id, channel_ids, read_states, member_roles } for the
	// client's initial state.
	readyPayload, _ := json.Marshal(map[string]any{
		"user_id":      claims.UserID,
		"channel_ids":  channelIDs,
		"read_states":  readStates,
		"member_roles": memberRoles,
	})
	readyEnvelope, err := makeEnvelope(v1.GatewayOpCode_GATEWAY_OP_READY, readyPayload)
	if err != nil {
		slog.Error("marshaling ready envelope", "err", err, "user", claims.UserID)
		gw.removeClient(client) // registered by now: unindex and unsubscribe it too
		return
	}
	// Fanout has been queueing events since addClient. If they filled the
	// buffer, a blocking send would hang here forever: the pumps that drain
	// Send and the removeClient that unindexes the client never start.
	select {
	case client.Send <- readyEnvelope:
	default:
		slog.Warn("send buffer full before ready, closing", "user", client.UserID, "device", client.DeviceID)
		gw.removeClient(client)
		return
	}

	// Fix 1: Start both pumps. When either exits it cancels the shared
	// context, causing the other to exit. A WaitGroup ensures both have
	// finished before we run cleanup.
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		defer cancel() // if writePump exits first, cancel readPump
		gw.writePump(ctx, client)
	}()
	go func() {
		defer wg.Done()
		defer cancel() // if readPump exits first, cancel writePump
		gw.readPump(ctx, client)
	}()

	wg.Wait()
	gw.removeClient(client)
}

// authenticateFirstMessage reads the first WebSocket message and expects an
// IDENTIFY envelope whose payload is a JSON object with a "token" field.
// A 5-second deadline is enforced.
//
// V1 simplification: IDENTIFY and READY use JSON-in-protobuf instead of
// dedicated proto message types. The outer envelope is protobuf
// (GatewayEnvelope), but the auth/ready payloads are JSON text encoded as
// bytes. This avoids needing separate IdentifyPayload/ReadyPayload proto
// messages for the handshake during early development. The client-side
// gateway.ts mirrors this pattern.
func (gw *Gateway) authenticateFirstMessage(conn *websocket.Conn) (*auth.Claims, error) {
	ctx, cancel := context.WithTimeout(context.Background(), authTimeout)
	defer cancel()

	_, data, err := conn.Read(ctx)
	if err != nil {
		return nil, fmt.Errorf("reading auth message: %w", err)
	}

	env, err := parseEnvelope(data)
	if err != nil {
		return nil, fmt.Errorf("parsing auth envelope: %w", err)
	}

	if env.Op != v1.GatewayOpCode_GATEWAY_OP_IDENTIFY {
		return nil, fmt.Errorf("expected IDENTIFY op, got %v", env.Op)
	}

	// Payload is JSON: {"token":"<jwt>"}
	var identifyPayload struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(env.Payload, &identifyPayload); err != nil {
		return nil, fmt.Errorf("parsing identify payload: %w", err)
	}
	if identifyPayload.Token == "" {
		return nil, fmt.Errorf("empty token in identify payload")
	}

	// Check verification cache first to avoid repeated Ed25519 verification
	var claims *auth.Claims
	if gw.verificationCache != nil {
		if cached, ok := gw.verificationCache.Get(identifyPayload.Token); ok {
			claims = cached
		}
	}

	if claims == nil {
		var err error
		claims, err = auth.ValidateTokenEd25519(identifyPayload.Token, gw.ed25519Keys.PublicKey)
		if err != nil {
			return nil, fmt.Errorf("invalid token: %w", err)
		}
		if claims.IsRefresh {
			return nil, fmt.Errorf("refresh token cannot be used for authentication")
		}

		// Cache validated claims
		if gw.verificationCache != nil {
			gw.verificationCache.Put(identifyPayload.Token, claims, claims.ExpiresAt)
		}
	}

	// Check if the device has been revoked (must run even for cached claims)
	if gw.tokenBlocklist != nil && gw.tokenBlocklist.IsDeviceBlocked(ctx, claims.DeviceID) {
		return nil, fmt.Errorf("device has been revoked")
	}

	return claims, nil
}

func (gw *Gateway) addClient(client *Client) {
	gw.mu.Lock()
	defer gw.mu.Unlock()

	// Maintain userClients index.
	gw.userClients[client.UserID] = append(gw.userClients[client.UserID], client)
	for _, chID := range client.Channels {
		if gw.channelClients[chID] == nil {
			gw.channelClients[chID] = make(map[*Client]struct{})
		}
		gw.channelClients[chID][client] = struct{}{}
	}
	for _, srvID := range client.Servers {
		if gw.serverClients[srvID] == nil {
			gw.serverClients[srvID] = make(map[*Client]struct{})
		}
		gw.serverClients[srvID][client] = struct{}{}
	}

	// Publish device-connected event for the notification service.
	gw.nc.Publish(subjects.DeviceConnected(client.UserID), []byte(client.DeviceID))
}

func (gw *Gateway) removeClient(client *Client) {
	// Unsubscribe from per-user channel refresh subject.
	if client.userSub != nil {
		client.userSub.Unsubscribe()
	}

	// Stop any pending debounce timer.
	client.refreshMu.Lock()
	if client.refreshTimer != nil {
		client.refreshTimer.Stop()
		client.refreshTimer = nil
	}
	client.refreshMu.Unlock()

	// Close the socket and stop the pumps after releasing gw.mu: on a live
	// socket, Close waits for the peer's close frame, up to five seconds.
	defer client.cancel()
	defer client.Conn.Close(websocket.StatusNormalClosure, "")

	gw.mu.Lock()
	defer gw.mu.Unlock()

	// Remove from userClients index.
	if uc := gw.userClients[client.UserID]; len(uc) > 0 {
		filtered := uc[:0]
		for _, c := range uc {
			if c != client {
				filtered = append(filtered, c)
			}
		}
		if len(filtered) == 0 {
			delete(gw.userClients, client.UserID)
		} else {
			gw.userClients[client.UserID] = filtered
		}
	}
	for _, chID := range client.Channels {
		delete(gw.channelClients[chID], client)
		if len(gw.channelClients[chID]) == 0 {
			delete(gw.channelClients, chID)
		}
	}
	for _, srvID := range client.Servers {
		delete(gw.serverClients[srvID], client)
		if len(gw.serverClients[srvID]) == 0 {
			delete(gw.serverClients, srvID)
		}
	}
	// Fix 1: use sync.Once to prevent double-close panic on Send channel.
	client.removed = true
	client.closeSend()

	// Another socket may still be open for this device: tabs share tokens,
	// and a reconnect can register before the old socket is torn down. The
	// device only goes offline with its last socket.
	for _, c := range gw.userClients[client.UserID] {
		if c.DeviceID == client.DeviceID {
			return
		}
	}
	// Publish device-disconnected event for the notification service.
	gw.nc.Publish(subjects.DeviceDisconnected(client.UserID), []byte(client.DeviceID))
}

// sendIfConnected queues payload for a client that may already be removed.
// Goroutines other than the connection's handler, which don't already hold
// gw.mu, must use it: checking removed under the read lock orders the send
// before or after removeClient closes Send.
func (gw *Gateway) sendIfConnected(client *Client, payload []byte) {
	gw.mu.RLock()
	defer gw.mu.RUnlock()
	if client.removed {
		return
	}
	select {
	case client.Send <- payload:
	default:
		go gw.closeSlowConsumer(client)
	}
}

// inChannel reports whether the client is subscribed to channelID.
// client.Channels is replaced by refreshClientChannels under gw.mu.
func (gw *Gateway) inChannel(client *Client, channelID string) bool {
	gw.mu.RLock()
	defer gw.mu.RUnlock()
	for _, ch := range client.Channels {
		if ch == channelID {
			return true
		}
	}
	return false
}

// debouncedRefreshClientChannels schedules a refresh of the client's
// channels after delay, coalescing signals that arrive while one is pending
// (e.g., a user added to 10 channels at once). A pending refresh is never
// pushed back, so a stream of signals can't put it off indefinitely: it reads
// the store when it runs, so it sees every change made before then, and a
// signal arriving while it runs schedules another.
func (gw *Gateway) debouncedRefreshClientChannels(client *Client, delay time.Duration) {
	client.refreshMu.Lock()
	defer client.refreshMu.Unlock()
	if client.refreshTimer != nil {
		return
	}
	client.refreshTimer = time.AfterFunc(delay, func() {
		client.refreshMu.Lock()
		client.refreshTimer = nil
		client.refreshMu.Unlock()
		gw.refreshClientChannels(client.ctx, client)
	})
}

// refreshClientChannels re-fetches the user's channels and servers, then
// updates the channel and server registries. Called when the user joins or
// leaves a server.
func (gw *Gateway) refreshClientChannels(ctx context.Context, client *Client) {
	// One refresh per client at a time, so an older read is never applied
	// over a newer one.
	client.refreshRunMu.Lock()
	defer client.refreshRunMu.Unlock()

	// Fetch new channel list outside the lock to avoid holding it during I/O.
	newChannels, err := gw.chatStore.GetUserChannels(ctx, client.UserID)
	if err != nil {
		slog.Error("refresh user channels", "err", err, "user", client.UserID)
		return
	}

	// Also refresh servers.
	newServers, err := gw.chatStore.ListServers(ctx, client.UserID)
	if err != nil {
		slog.Error("refresh user servers", "err", err, "user", client.UserID)
		return
	}
	newServerIDs := make([]string, len(newServers))
	for i, srv := range newServers {
		newServerIDs[i] = srv.ID
	}

	newChSet := make(map[string]bool, len(newChannels))
	for _, ch := range newChannels {
		newChSet[ch] = true
	}
	newSrvSet := make(map[string]bool, len(newServerIDs))
	for _, s := range newServerIDs {
		newSrvSet[s] = true
	}

	gw.mu.Lock()
	defer gw.mu.Unlock()

	// The store reads above can finish after the client disconnected.
	// Indexing it again would route events to its closed Send channel.
	if client.removed {
		return
	}

	// Build old sets inside the lock to prevent races.
	oldChSet := make(map[string]bool, len(client.Channels))
	for _, ch := range client.Channels {
		oldChSet[ch] = true
	}
	oldSrvSet := make(map[string]bool, len(client.Servers))
	for _, s := range client.Servers {
		oldSrvSet[s] = true
	}

	// Remove channels no longer present.
	for _, chID := range client.Channels {
		if !newChSet[chID] {
			delete(gw.channelClients[chID], client)
			if len(gw.channelClients[chID]) == 0 {
				delete(gw.channelClients, chID)
			}
		}
	}
	// Add new channels.
	for _, chID := range newChannels {
		if !oldChSet[chID] {
			if gw.channelClients[chID] == nil {
				gw.channelClients[chID] = make(map[*Client]struct{})
			}
			gw.channelClients[chID][client] = struct{}{}
		}
	}
	client.Channels = newChannels

	// Remove servers no longer present.
	for _, srvID := range client.Servers {
		if !newSrvSet[srvID] {
			delete(gw.serverClients[srvID], client)
			if len(gw.serverClients[srvID]) == 0 {
				delete(gw.serverClients, srvID)
			}
		}
	}
	// Add new servers.
	for _, srvID := range newServerIDs {
		if !oldSrvSet[srvID] {
			if gw.serverClients[srvID] == nil {
				gw.serverClients[srvID] = make(map[*Client]struct{})
			}
			gw.serverClients[srvID][client] = struct{}{}
		}
	}
	client.Servers = newServerIDs
}

func (gw *Gateway) readPump(ctx context.Context, client *Client) {
	client.Conn.SetReadLimit(maxMessageSize)

	for {
		_, data, err := client.Conn.Read(ctx)
		if err != nil {
			return
		}

		// Per-connection rate limiting: drop messages that exceed the limit.
		if !client.rateLimiter.Allow() {
			slog.Warn("rate limited", "user", client.UserID)
			continue
		}

		env, err := parseEnvelope(data)
		if err != nil {
			slog.Warn("invalid envelope", "err", err, "user", client.UserID)
			continue
		}

		switch env.Op {
		case v1.GatewayOpCode_GATEWAY_OP_HEARTBEAT:
			ack, err := makeEnvelope(v1.GatewayOpCode_GATEWAY_OP_HEARTBEAT_ACK, nil)
			if err != nil {
				slog.Error("marshaling heartbeat ack", "err", err)
				continue
			}
			select {
			case client.Send <- ack:
			default:
				go gw.closeSlowConsumer(client)
			}
			gw.heartbeatMu.Lock()
			gw.heartbeatBatch[client.UserID] = struct{}{}
			gw.heartbeatMu.Unlock()

		case v1.GatewayOpCode_GATEWAY_OP_TYPING_START:
			typingEvent := &v1.TypingEvent{}
			if err := proto.Unmarshal(env.Payload, typingEvent); err != nil {
				slog.Warn("invalid typing_start payload", "err", err)
				continue
			}
			// Override userId with authenticated identity to prevent spoofing.
			typingEvent.UserId = client.UserID

			// Verify channel membership before broadcasting.
			if !gw.inChannel(client, typingEvent.ChannelId) {
				slog.Warn("typing_start for non-member channel", "user", client.UserID, "channel", typingEvent.ChannelId)
				continue
			}
			event := &v1.Event{
				Type: v1.EventType_EVENT_TYPE_TYPING_START,
				Payload: &v1.Event_TypingStart{
					TypingStart: typingEvent,
				},
			}
			eventBytes, err := proto.Marshal(event)
			if err != nil {
				slog.Warn("marshal typing event", "err", err)
				continue
			}
			gw.nc.Publish(subjects.DeliverChannel(typingEvent.ChannelId), eventBytes)

		case v1.GatewayOpCode_GATEWAY_OP_SEND_MESSAGE:
			// Forward as ConnectRPC call to chat service
			sendReq := &v1.SendMessageRequest{}
			if err := proto.Unmarshal(env.Payload, sendReq); err != nil {
				slog.Warn("invalid send_message payload", "err", err)
				continue
			}
			// Fix 4: use cached internal token instead of generating per-message.
			token, err := gw.getInternalToken(client)
			if err != nil {
				slog.Error("generate internal token", "err", err, "user", client.UserID)
				continue
			}
			req := connect.NewRequest(sendReq)
			req.Header().Set("Authorization", "Bearer "+token)
			_, err = gw.chatClient.SendMessage(ctx, req)
			if err != nil {
				slog.Warn("send message forwarding", "err", err, "user", client.UserID)
			}
		}
	}
}

func (gw *Gateway) writePump(ctx context.Context, client *Client) {
	ticker := time.NewTicker(pingInterval)
	defer ticker.Stop()

	for {
		select {
		case msg, ok := <-client.Send:
			if !ok {
				return
			}
			writeCtx, cancel := context.WithTimeout(ctx, writeTimeout)
			err := client.Conn.Write(writeCtx, websocket.MessageBinary, msg)
			cancel()
			if err != nil {
				return
			}
		case <-ticker.C:
			pingCtx, cancel := context.WithTimeout(ctx, writeTimeout)
			err := client.Conn.Ping(pingCtx)
			cancel()
			if err != nil {
				return
			}
		case <-ctx.Done():
			return
		}
	}
}

// getInternalToken returns a cached internal JWT for the client, regenerating
// it only when the cache has expired (Fix 4).
func (gw *Gateway) getInternalToken(client *Client) (string, error) {
	client.tokenMu.Lock()
	defer client.tokenMu.Unlock()

	if client.cachedToken != "" && time.Now().Before(client.tokenExpiry) {
		return client.cachedToken, nil
	}

	token, _, err := auth.GenerateTokenPairEd25519(client.UserID, client.DeviceID, gw.ed25519Keys, gw.instanceURL, false)
	if err != nil {
		return "", fmt.Errorf("generating internal token: %w", err)
	}

	client.cachedToken = token
	client.tokenExpiry = time.Now().Add(tokenCacheTTL)
	return token, nil
}
