package main

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/livekit/protocol/livekit"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/subjects"
	"github.com/nats-io/nats.go"
)

// LiveKit admits whoever holds a valid token and never asks Meza again, so
// losing access to a voice channel (kick, ban, leaving the server, a role or
// override change, the channel made private or deleted) must remove the
// participant from its room here. The chat service's server signals start a
// sweep of that server's rooms, and a periodic sweep of every room catches a
// signal that was lost.
//
// Removing someone revokes nothing: they still hold a token, the one LiveKit
// refreshed for them in the call (valid for up to 10 minutes) if not their
// own. So whoever is removed is watched for that long, and removed again
// within moments of coming back.

const (
	// sweepDelay coalesces the burst of signals one change sends (a kick
	// publishes a member event and an access change) into one sweep.
	sweepDelay = 250 * time.Millisecond
	// fullSweepInterval bounds how long anyone without access stays in a
	// room when no signal reaches this service.
	fullSweepInterval = 30 * time.Second
	sweepTimeout      = 20 * time.Second
	// evictedWatch outlasts any token an evicted participant can hold: their
	// join token or LiveKit's last refresh of it, each valid 10 minutes.
	evictedWatch    = joinTokenTTL + time.Minute
	evictedInterval = 2 * time.Second

	previewIdentityPrefix = "preview:"
	roomPrefix            = "meza-"
)

// accessSweeper evicts LiveKit participants who no longer have access.
type accessSweeper struct {
	svc *voiceService

	mu      sync.Mutex
	pending map[string]bool            // servers waiting for a sweep
	all     bool                       // every room is waiting for one
	armed   bool                       // a sweep is scheduled or running
	evicted map[roomIdentity]time.Time // removed participants, watched until then
}

// roomIdentity is a participant in a room.
type roomIdentity struct{ room, identity string }

func newAccessSweeper(svc *voiceService) *accessSweeper {
	return &accessSweeper{svc: svc, pending: map[string]bool{}, evicted: map[roomIdentity]time.Time{}}
}

// run subscribes to the chat service's server signals and sweeps every room
// periodically until ctx ends.
func (a *accessSweeper) run(ctx context.Context, nc *nats.Conn) error {
	for _, subject := range []string{
		subjects.ServerAccessWildcard(),  // roles, overrides, categories
		subjects.ServerMemberWildcard(),  // kick, ban, leave
		subjects.ServerChannelWildcard(), // private, member removed, deleted
	} {
		if _, err := nc.Subscribe(subject, func(msg *nats.Msg) {
			// meza.server.<kind>.<serverID>
			if parts := strings.Split(msg.Subject, "."); len(parts) == 4 && parts[3] != "" {
				a.schedule(parts[3])
			}
		}); err != nil {
			return fmt.Errorf("subscribe %s: %w", subject, err)
		}
	}
	// Signals sent while cut off from NATS are lost.
	onReconnect := nc.ReconnectHandler()
	nc.SetReconnectHandler(func(c *nats.Conn) {
		if onReconnect != nil {
			onReconnect(c)
		}
		a.schedule("")
	})

	go func() {
		sweep := time.NewTicker(fullSweepInterval)
		defer sweep.Stop()
		watch := time.NewTicker(evictedInterval)
		defer watch.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-sweep.C:
				a.schedule("")
			case <-watch.C:
				a.recheckEvicted(ctx)
			}
		}
	}()
	return nil
}

// schedule queues a sweep of serverID's rooms, or of every room for "".
// One sweep runs at a time; what arrives meanwhile waits for the next.
func (a *accessSweeper) schedule(serverID string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if serverID == "" {
		a.all = true
	} else {
		a.pending[serverID] = true
	}
	if !a.armed {
		a.armed = true
		time.AfterFunc(sweepDelay, a.flush)
	}
}

func (a *accessSweeper) flush() {
	a.mu.Lock()
	servers := a.pending
	if a.all {
		servers = nil
	}
	a.pending, a.all = map[string]bool{}, false
	a.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), sweepTimeout)
	removed := a.svc.sweepRooms(ctx, servers)
	cancel()

	a.mu.Lock()
	defer a.mu.Unlock()
	a.watchEvicted(removed)
	if a.all || len(a.pending) > 0 {
		time.AfterFunc(sweepDelay, a.flush)
	} else {
		a.armed = false
	}
}

// watchEvicted starts, or restarts, the watch on each removed participant.
// Called with a.mu held.
func (a *accessSweeper) watchEvicted(removed []roomIdentity) {
	until := time.Now().Add(evictedWatch)
	for _, r := range removed {
		a.evicted[r] = until
	}
}

// recheckEvicted removes again anyone watched who is back in the room without
// access, and stops watching whoever has access again or whose watch is over.
func (a *accessSweeper) recheckEvicted(ctx context.Context) {
	now := time.Now()
	a.mu.Lock()
	var watched []roomIdentity
	for r, until := range a.evicted {
		if now.After(until) {
			delete(a.evicted, r)
		} else {
			watched = append(watched, r)
		}
	}
	a.mu.Unlock()
	if len(watched) == 0 {
		return
	}

	ctx, cancel := context.WithTimeout(ctx, sweepTimeout)
	defer cancel()
	var removed, readmitted []roomIdentity
	for _, r := range watched {
		if _, err := a.svc.lkClient.GetParticipant(ctx, &livekit.RoomParticipantIdentity{Room: r.room, Identity: r.identity}); err != nil {
			if !isNotFound(err) {
				slog.Error("voice sweep: get evicted participant", "err", err, "user", r.identity, "room", r.room)
			}
			continue
		}
		switch a.svc.evictIfDenied(ctx, r.room, strings.TrimPrefix(r.room, roomPrefix), r.identity) {
		case evictRemoved:
			removed = append(removed, r)
		case evictAllowed:
			readmitted = append(readmitted, r)
		}
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	a.watchEvicted(removed)
	for _, r := range readmitted {
		delete(a.evicted, r)
	}
}

// sweepRooms removes, from every active room of the given servers (every
// room when servers is nil), each participant who may no longer join it,
// and deletes the room of a channel that no longer exists. An error checking
// someone leaves them in: a database blip must not empty every call, and
// the next sweep checks again.
// It returns who it removed.
func (s *voiceService) sweepRooms(ctx context.Context, servers map[string]bool) []roomIdentity {
	rooms, err := s.lkClient.ListRooms(ctx, &livekit.ListRoomsRequest{})
	if err != nil {
		slog.Error("voice sweep: list livekit rooms", "err", err)
		return nil
	}
	var removed []roomIdentity
	for _, room := range rooms.Rooms {
		channelID, ok := strings.CutPrefix(room.Name, roomPrefix)
		if !ok {
			continue
		}
		ch, err := s.chatStore.GetChannel(ctx, channelID)
		if err != nil {
			if isNotFound(err) {
				s.deleteRoom(ctx, room.Name)
			} else {
				slog.Error("voice sweep: get channel", "err", err, "channel", channelID)
			}
			continue
		}
		if servers != nil && !servers[ch.ServerID] {
			continue
		}
		removed = append(removed, s.sweepRoom(ctx, room.Name, channelID)...)
	}
	return removed
}

func (s *voiceService) sweepRoom(ctx context.Context, room, channelID string) []roomIdentity {
	resp, err := s.lkClient.ListParticipants(ctx, &livekit.ListParticipantsRequest{Room: room})
	if err != nil {
		if !isNotFound(err) {
			slog.Error("voice sweep: list participants", "err", err, "room", room)
		}
		return nil
	}
	var removed []roomIdentity
	for _, p := range resp.Participants {
		if s.evictIfDenied(ctx, room, channelID, p.Identity) == evictRemoved {
			removed = append(removed, roomIdentity{room, p.Identity})
		}
	}
	return removed
}

type evictResult int

const (
	evictAllowed evictResult = iota
	evictRemoved
	evictFailed // checking or removing failed; try again next time
)

// evictIfDenied removes the participant unless they may join the channel.
func (s *voiceService) evictIfDenied(ctx context.Context, room, channelID, identity string) evictResult {
	// What joining needs: a preview token, too, can hear the room.
	userID := strings.TrimPrefix(identity, previewIdentityPrefix)
	allowed, _, err := s.checkChannelAccess(ctx, userID, channelID, permissions.Connect)
	if err != nil {
		slog.Error("voice sweep: check access", "err", err, "user", identity, "channel", channelID)
		return evictFailed
	}
	if allowed {
		return evictAllowed
	}
	_, err = s.lkClient.RemoveParticipant(ctx, &livekit.RoomParticipantIdentity{Room: room, Identity: identity})
	if err != nil && !isNotFound(err) {
		slog.Error("voice sweep: remove participant", "err", err, "user", identity, "room", room)
		return evictFailed
	}
	slog.Info("voice sweep: removed participant without access", "user", identity, "room", room)
	return evictRemoved
}

func (s *voiceService) deleteRoom(ctx context.Context, room string) {
	if _, err := s.lkClient.DeleteRoom(ctx, &livekit.DeleteRoomRequest{Room: room}); err != nil && !isNotFound(err) {
		slog.Error("voice sweep: delete room of deleted channel", "err", err, "room", room)
		return
	}
	slog.Info("voice sweep: deleted room of deleted channel", "room", room)
}
