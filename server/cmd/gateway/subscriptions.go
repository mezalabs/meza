package main

import (
	"context"
	"log/slog"
	"maps"
	"slices"
	"sync"
	"time"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/store"
)

// Which channels a client gets live events from. A client is subscribed to
// exactly the channels its user has access to under the one rule in
// store.ChannelPermissionStore, and follows changes while connected:
//
//   - the user's own (joining or leaving a server, a DM or a private channel)
//     arrive on meza.user.subscription.<user> and reload that user;
//   - a server's (roles, role assignments, overrides, channels created, moved
//     or made private) arrive on meza.server.access.<server>, and reload that
//     server's channels for everyone connected in it, in one batch;
//   - after a NATS reconnect every client is reloaded, since signals sent
//     meanwhile were lost.
//
// Each client is also told which channels and categories it gained or lost, see
// visibility.go.
//
// When a reload fails the subscriptions it was to check are dropped, the
// connection stays up, and the reload is retried until it succeeds.

const (
	refreshTimeout  = 5 * time.Second
	refreshRetryMin = time.Second
	refreshRetryMax = 30 * time.Second
)

// channelAccess answers which channels and categories users may see, and what
// those are. See store.ChannelPermissionStore.
type channelAccess interface {
	AccessibleChannels(ctx context.Context, userIDs []string, serverID string) (channels, categories map[string]map[string]string, err error)
	GetChannelsAndCategories(ctx context.Context, channelIDs, categoryIDs []string) ([]*models.Channel, []*models.ChannelGroup, error)
}

var _ channelAccess = (*store.ChannelPermissionStore)(nil)

// refresher runs a reload soon after it is asked to. Requests within
// refreshDebounceDelay of the first share a run, runs never overlap, and one
// requested during a run gets another after it. A failed run is retried with
// backoff.
type refresher struct {
	run func() error

	mu       sync.Mutex
	timer    *time.Timer // pending run, if any
	due      time.Time
	running  bool
	again    bool
	stopped  bool
	failures int
}

// request asks for a run that starts after this call.
func (r *refresher) request() { r.schedule(refreshDebounceDelay) }

// schedule asks for a run within the given delay.
func (r *refresher) schedule(after time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.scheduleLocked(after)
}

func (r *refresher) scheduleLocked(after time.Duration) {
	if r.stopped {
		return
	}
	if r.running {
		r.again = true
		return
	}
	due := time.Now().Add(after)
	if r.timer != nil {
		// A pending run that comes first covers this request. Don't push it
		// back: a steady stream of changes would put off every one of them.
		if !r.due.After(due) {
			return
		}
		r.timer.Stop()
	}
	r.due = due
	r.timer = time.AfterFunc(after, r.fire)
}

func (r *refresher) fire() {
	r.mu.Lock()
	if r.stopped || r.running {
		r.mu.Unlock()
		return
	}
	r.timer, r.running, r.again = nil, true, false
	r.mu.Unlock()

	err := r.run()

	r.mu.Lock()
	defer r.mu.Unlock()
	r.running = false
	switch {
	case err != nil:
		delay := min(refreshRetryMin<<min(r.failures, 10), refreshRetryMax)
		r.failures++
		r.scheduleLocked(delay)
	case r.again:
		r.failures = 0
		r.scheduleLocked(refreshDebounceDelay)
	default:
		r.failures = 0
	}
}

// stop cancels any pending run and refuses new ones. A run already started
// finishes on its own.
func (r *refresher) stop() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.stopped = true
	if r.timer != nil {
		r.timer.Stop()
		r.timer = nil
	}
}

// serverChanged reloads a server's channels for the clients connected in it,
// after an event that may change who sees what.
func (gw *Gateway) serverChanged(serverID string) {
	gw.mu.RLock()
	connected := len(gw.serverClients[serverID]) > 0
	gw.mu.RUnlock()
	if !connected {
		return
	}
	gw.refreshersMu.Lock()
	r := gw.serverRefreshers[serverID]
	if r == nil {
		r = &refresher{run: func() error { return gw.refreshServer(serverID) }}
		gw.serverRefreshers[serverID] = r
	}
	gw.refreshersMu.Unlock()
	r.request()
}

// deletion is when a server was deleted: the reload number then, and the time.
type deletion struct {
	seq uint64
	at  time.Time
}

// dropServer takes a deleted server's clients out of it, and its channels with
// it. They aren't told of each channel: on SERVER_DELETE they drop them all.
// A reload that read the server before the delete can't bring it back, see
// goneSince, for as long as such a reload may run.
func (gw *Gateway) dropServer(serverID string) {
	seq := gw.refreshSeq.Add(1)
	inServer := func(srv string) bool { return srv == serverID }
	gw.mu.Lock()
	defer gw.mu.Unlock()
	now := time.Now()
	maps.DeleteFunc(gw.deletedServers, func(_ string, d deletion) bool { return now.Sub(d.at) > 2*refreshTimeout })
	gw.deletedServers[serverID] = deletion{seq: seq, at: now}
	for client := range gw.serverClients[serverID] {
		client.Servers = slices.DeleteFunc(slices.Clone(client.Servers), inServer)
		gw.setChannelsLocked(client, nil, nil, inServer)
		delete(client.told, serverID)
	}
	delete(gw.serverClients, serverID)
}

// goneSince reports whether serverID was deleted after reload seq read it.
// Call with gw.mu held.
func (gw *Gateway) goneSince(serverID string, seq uint64) bool {
	d, ok := gw.deletedServers[serverID]
	return ok && d.seq > seq
}

// refreshAllClients reloads every client's servers and channels. Changes made
// while the gateway was cut off from NATS were announced to nobody here, users
// joining and leaving servers included. Spread out, about a thousand a second,
// so that they don't all query at once.
func (gw *Gateway) refreshAllClients() {
	gw.mu.RLock()
	defer gw.mu.RUnlock()
	n := 0
	for _, clients := range gw.userClients {
		for _, client := range clients {
			client.refresh.schedule(refreshDebounceDelay + time.Duration(n)*time.Millisecond)
			n++
		}
	}
}

// refreshServer reloads one server's channels for every client in it.
func (gw *Gateway) refreshServer(serverID string) error {
	// Taken before any read: see Client.refreshed.
	seq := gw.refreshSeq.Add(1)

	gw.mu.RLock()
	users := make(map[string]struct{})
	for client := range gw.serverClients[serverID] {
		users[client.UserID] = struct{}{}
	}
	gw.mu.RUnlock()
	if len(users) == 0 {
		return nil
	}
	userIDs := make([]string, 0, len(users))
	for id := range users {
		userIDs = append(userIDs, id)
	}

	ctx, cancel := context.WithTimeout(context.Background(), refreshTimeout)
	defer cancel()
	channels, categories, err := gw.access.AccessibleChannels(ctx, userIDs, serverID)
	if err != nil {
		slog.Error("refresh server channels: unsubscribing its members until it succeeds", "err", err, "server", serverID)
		channels, categories = nil, nil
	}

	gained := make(map[*Client][]string)
	inScope := func(srv string) bool { return srv == serverID }
	gw.mu.Lock()
	for client := range gw.serverClients[serverID] {
		// Clients of users who connected since loaded their own.
		if _, ok := users[client.UserID]; ok && client.refreshed[serverID] < seq && client.refreshedAll < seq {
			gw.setChannelsLocked(client, channels[client.UserID], categories[client.UserID], inScope)
			client.refreshed[serverID] = seq
			if err == nil {
				gained[client] = gw.settleLocked(client, inScope)
			}
		}
	}
	gw.mu.Unlock()
	if err != nil {
		return err
	}
	if err := gw.announce(ctx, gained); err != nil {
		slog.Error("refresh server channels: retrying", "err", err, "server", serverID)
		return err
	}
	return nil
}

// refreshClient reloads everything a client is subscribed to: its servers and
// the channels it may see in them, and its DMs. It returns the servers it read.
func (gw *Gateway) refreshClient(client *Client) ([]string, error) {
	seq := gw.refreshSeq.Add(1)
	ctx, cancel := context.WithTimeout(context.Background(), refreshTimeout)
	defer cancel()

	// A failed read of any of these unsubscribes the client below, until a
	// reload succeeds.
	var serverIDs []string
	var servers []*models.Server
	err := gw.refreshBlocks(ctx, client, seq)
	if err == nil {
		servers, err = gw.chatStore.ListServers(ctx, client.UserID)
	}
	if err == nil {
		serverIDs = make([]string, len(servers))
		for i, srv := range servers {
			serverIDs[i] = srv.ID
		}
		// Index the servers first. A change to one of them from here on
		// reaches this client through refreshServer; one before it is in what
		// the channel query below reads.
		serverIDs = gw.setServers(client, seq, serverIDs)
		var channels, categories map[string]map[string]string
		channels, categories, err = gw.access.AccessibleChannels(ctx, []string{client.UserID}, "")
		if err == nil {
			gained := gw.setAllChannels(client, seq, channels[client.UserID], categories[client.UserID])
			if err := gw.announce(ctx, map[*Client][]string{client: gained}); err != nil {
				slog.Error("refresh user channels: retrying", "err", err, "user", client.UserID)
				return nil, err
			}
			return serverIDs, nil
		}
	}
	slog.Error("refresh user channels: unsubscribing the client until it succeeds", "err", err, "user", client.UserID)
	gw.setServers(client, seq, nil)
	gw.mu.Lock()
	defer gw.mu.Unlock()
	if client.refreshedAll < seq {
		// Everything, even a server settled since: no longer indexed under its
		// servers, the client wouldn't hear of their next change.
		gw.setChannelsLocked(client, nil, nil, func(string) bool { return true })
	}
	return nil, err
}

// refreshBlocks reloads who the client's user has a block with, either way.
// Each user newly blocked is sent as offline, replacing whatever presence the
// client last had for them. On failure it keeps the set it had: a reload
// follows the block that changed it, and is retried until it succeeds.
func (gw *Gateway) refreshBlocks(ctx context.Context, client *Client, seq uint64) error {
	if gw.blocks == nil {
		return nil
	}
	ids, err := gw.blocks.ListBlockedEither(ctx, client.UserID)
	if err != nil {
		slog.Error("refresh user blocks: retrying", "err", err, "user", client.UserID)
		return err
	}
	blocked := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		blocked[id] = struct{}{}
	}
	gw.mu.Lock()
	defer gw.mu.Unlock()
	// A slower, older read mustn't replace a newer one; see Client.refreshed.
	if client.removed || client.blocksSeq > seq {
		return nil
	}
	old := client.blocked
	client.blocked, client.blocksSeq = blocked, seq
	if old == nil {
		return nil // the client reads presence after READY, blocks applied
	}
	for id := range blocked {
		if _, had := old[id]; had {
			continue
		}
		gw.sendLocked(client, signalEnvelope(&v1.Event{
			Type:    v1.EventType_EVENT_TYPE_PRESENCE_UPDATE,
			Payload: &v1.Event_PresenceUpdate{PresenceUpdate: offlinePresence(id)},
		}))
	}
	return nil
}

// offlinePresence is how a user with a block between them and the client
// looks: offline, with no status text.
func offlinePresence(userID string) *v1.GetPresenceResponse {
	return &v1.GetPresenceResponse{UserId: userID, Status: v1.PresenceStatus_PRESENCE_STATUS_OFFLINE}
}

// setServers indexes the client under the servers reload seq read, less any
// deleted since, and returns those.
func (gw *Gateway) setServers(client *Client, seq uint64, serverIDs []string) []string {
	gw.mu.Lock()
	defer gw.mu.Unlock()
	if len(gw.deletedServers) > 0 {
		serverIDs = slices.DeleteFunc(slices.Clone(serverIDs), func(id string) bool { return gw.goneSince(id, seq) })
	}
	// The store reads can finish after the client disconnected. Indexing it
	// again would route events to its closed Send channel.
	if client.removed || client.refreshedAll > seq {
		return serverIDs
	}
	for _, id := range client.Servers {
		unindex(gw.serverClients, id, client)
	}
	for _, id := range serverIDs {
		index(gw.serverClients, id, client)
	}
	client.Servers = serverIDs
	return serverIDs
}

// setAllChannels replaces the client's channels and categories, except in
// servers a later refreshServer has already settled. It returns those the
// client gained, see settleLocked.
func (gw *Gateway) setAllChannels(client *Client, seq uint64, channels, categories map[string]string) []string {
	gw.mu.Lock()
	defer gw.mu.Unlock()
	if client.refreshedAll > seq {
		return nil
	}
	inScope := func(srv string) bool { return client.refreshed[srv] < seq && !gw.goneSince(srv, seq) }
	gw.setChannelsLocked(client, channels, categories, inScope)
	gained := gw.settleLocked(client, inScope)
	client.refreshedAll = seq
	for srv, at := range client.refreshed {
		if at < seq {
			delete(client.refreshed, srv)
		}
	}
	return gained
}

// setChannelsLocked makes these the client's channels and categories in the
// servers that inScope picks ("" stands for DMs), leaving the rest. Call with
// gw.mu held.
func (gw *Gateway) setChannelsLocked(client *Client, channels, categories map[string]string, inScope func(serverID string) bool) {
	if client.removed {
		return
	}
	for ch, srv := range client.Channels {
		if _, keep := channels[ch]; !keep && inScope(srv) {
			unindex(gw.channelClients, ch, client)
			delete(client.Channels, ch)
		}
	}
	for ch, srv := range channels {
		if inScope(srv) {
			index(gw.channelClients, ch, client)
			client.Channels[ch] = srv
		}
	}
	maps.DeleteFunc(client.Categories, func(_, srv string) bool { return inScope(srv) })
	for id, srv := range categories {
		if inScope(srv) {
			client.Categories[id] = srv
		}
	}
}

func index(m map[string]map[*Client]struct{}, id string, client *Client) {
	if m[id] == nil {
		m[id] = make(map[*Client]struct{})
	}
	m[id][client] = struct{}{}
}

func unindex(m map[string]map[*Client]struct{}, id string, client *Client) {
	delete(m[id], client)
	if len(m[id]) == 0 {
		delete(m, id)
	}
}
