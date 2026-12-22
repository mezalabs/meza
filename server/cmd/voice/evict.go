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
	fullSweepInterval = 2 * time.Minute
	sweepTimeout      = 20 * time.Second
	// evictedWatch outlasts any token an evicted participant can hold: their
	// join token or LiveKit's last refresh of it, each valid 10 minutes.
	evictedWatch    = joinTokenTTL + time.Minute
	evictedInterval = 2 * time.Second
)

// accessSweeper evicts LiveKit participants who no longer have access. Its
// loop does every sweep and recheck, one at a time.
type accessSweeper struct {
	svc  *voiceService
	wake chan struct{}

	mu      sync.Mutex
	pending map[string]bool // servers waiting for a sweep
	all     bool            // every room is waiting for one

	evicted map[participant]time.Time // removed, watched until then; the loop's own
}

// participant is someone in a channel's room.
type participant struct{ channelID, identity string }

func newAccessSweeper(svc *voiceService) *accessSweeper {
	return &accessSweeper{
		svc:     svc,
		wake:    make(chan struct{}, 1),
		pending: map[string]bool{},
		evicted: map[participant]time.Time{},
	}
}

// run subscribes to the chat service's server signals and starts the loop,
// which runs until ctx ends.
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
	go a.loop(ctx)
	return nil
}

func (a *accessSweeper) loop(ctx context.Context) {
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
		case <-a.wake:
			select {
			case <-ctx.Done():
				return
			case <-time.After(sweepDelay):
			}
			a.flush(ctx)
		case <-watch.C:
			a.recheckEvicted(ctx)
		}
	}
}

// schedule queues a sweep of serverID's rooms, or of every room for "".
func (a *accessSweeper) schedule(serverID string) {
	a.mu.Lock()
	if serverID == "" {
		a.all = true
	} else {
		a.pending[serverID] = true
	}
	a.mu.Unlock()
	select {
	case a.wake <- struct{}{}:
	default: // a sweep is already on its way
	}
}

func (a *accessSweeper) flush(ctx context.Context) {
	a.mu.Lock()
	servers := a.pending
	if a.all {
		servers = nil
	}
	a.pending, a.all = map[string]bool{}, false
	a.mu.Unlock()

	ctx, cancel := context.WithTimeout(ctx, sweepTimeout)
	defer cancel()
	a.watchEvicted(a.svc.sweepRooms(ctx, servers))
}

// watchEvicted starts, or restarts, the watch on each removed participant.
func (a *accessSweeper) watchEvicted(removed []participant) {
	until := time.Now().Add(evictedWatch)
	for _, p := range removed {
		a.evicted[p] = until
	}
}

// recheckEvicted removes again anyone watched who is back in the room
// without access.
func (a *accessSweeper) recheckEvicted(ctx context.Context) {
	if len(a.evicted) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, sweepTimeout)
	defer cancel()
	now := time.Now()
	var removed []participant
	for p, until := range a.evicted {
		if now.After(until) {
			delete(a.evicted, p)
			continue
		}
		room := roomName(p.channelID)
		if _, err := a.svc.lkClient.GetParticipant(ctx, &livekit.RoomParticipantIdentity{Room: room, Identity: p.identity}); err != nil {
			if !isNotFound(err) {
				slog.Error("voice sweep: get evicted participant", "err", err, "user", p.identity, "room", room)
			}
			continue
		}
		if a.svc.evictIfDenied(ctx, p.channelID, p.identity) {
			removed = append(removed, p)
		}
	}
	a.watchEvicted(removed)
}

// sweepRooms removes, from every active room of the given servers (every
// room when servers is nil), each participant who may no longer join it,
// and deletes the room of a channel that no longer exists. An error checking
// someone leaves them in: a database blip must not empty every call, and
// the next sweep checks again. It returns who it removed.
func (s *voiceService) sweepRooms(ctx context.Context, servers map[string]bool) []participant {
	rooms, err := s.lkClient.ListRooms(ctx, &livekit.ListRoomsRequest{})
	if err != nil {
		slog.Error("voice sweep: list livekit rooms", "err", err)
		return nil
	}
	var removed []participant
	for _, room := range rooms.Rooms {
		channelID, ok := channelIDFromRoom(room.Name)
		if !ok {
			continue
		}
		ch, err := s.chatStore.GetChannel(ctx, channelID)
		if err != nil {
			if !isNotFound(err) {
				slog.Error("voice sweep: get channel", "err", err, "channel", channelID)
			} else if _, err := s.lkClient.DeleteRoom(ctx, &livekit.DeleteRoomRequest{Room: room.Name}); err != nil && !isNotFound(err) {
				slog.Error("voice sweep: delete room of deleted channel", "err", err, "room", room.Name)
			} else {
				slog.Info("voice sweep: deleted room of deleted channel", "room", room.Name)
			}
			continue
		}
		if servers != nil && !servers[ch.ServerID] {
			continue
		}
		removed = append(removed, s.sweepRoom(ctx, channelID)...)
	}
	return removed
}

func (s *voiceService) sweepRoom(ctx context.Context, channelID string) []participant {
	room := roomName(channelID)
	resp, err := s.lkClient.ListParticipants(ctx, &livekit.ListParticipantsRequest{Room: room})
	if err != nil {
		if !isNotFound(err) {
			slog.Error("voice sweep: list participants", "err", err, "room", room)
		}
		return nil
	}
	var removed []participant
	for _, p := range resp.Participants {
		if s.evictIfDenied(ctx, channelID, p.Identity) {
			removed = append(removed, participant{channelID, p.Identity})
		}
	}
	return removed
}

// evictIfDenied removes the participant from the channel's room unless they
// may join it, and reports whether it removed them.
func (s *voiceService) evictIfDenied(ctx context.Context, channelID, identity string) bool {
	// What joining needs: a preview token, too, can hear the room.
	userID := strings.TrimPrefix(identity, previewIdentityPrefix)
	allowed, _, err := s.checkChannelAccess(ctx, userID, channelID, permissions.Connect)
	if err != nil {
		slog.Error("voice sweep: check access", "err", err, "user", identity, "channel", channelID)
		return false
	}
	if allowed {
		return false
	}
	room := roomName(channelID)
	_, err = s.lkClient.RemoveParticipant(ctx, &livekit.RoomParticipantIdentity{Room: room, Identity: identity})
	if err != nil && !isNotFound(err) {
		slog.Error("voice sweep: remove participant", "err", err, "user", identity, "room", room)
		return false
	}
	slog.Info("voice sweep: removed participant without access", "user", identity, "room", room)
	return true
}
