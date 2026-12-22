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
// sweep of that server's rooms; a periodic sweep of every room catches a
// signal that was lost, and someone rejoining with the token LiveKit
// refreshed for them while they were in the call (valid for 10 minutes).

const (
	// sweepDelay coalesces the burst of signals one change sends (a kick
	// publishes a member event and an access change) into one sweep.
	sweepDelay = 250 * time.Millisecond
	// fullSweepInterval bounds how long anyone without access stays in a
	// room when no signal reaches this service.
	fullSweepInterval = 30 * time.Second
	sweepTimeout      = 20 * time.Second

	previewIdentityPrefix = "preview:"
	roomPrefix            = "meza-"
)

// accessSweeper evicts LiveKit participants who no longer have access.
type accessSweeper struct {
	svc *voiceService

	mu      sync.Mutex
	pending map[string]bool // server IDs waiting for a sweep; "" means all
	timer   *time.Timer
}

func newAccessSweeper(svc *voiceService) *accessSweeper {
	return &accessSweeper{svc: svc, pending: map[string]bool{}}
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
		ticker := time.NewTicker(fullSweepInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				a.schedule("")
			}
		}
	}()
	return nil
}

// schedule queues a sweep of serverID's rooms, or of every room for "".
func (a *accessSweeper) schedule(serverID string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.pending[serverID] = true
	if a.timer == nil {
		a.timer = time.AfterFunc(sweepDelay, a.flush)
	}
}

func (a *accessSweeper) flush() {
	a.mu.Lock()
	servers := a.pending
	a.pending = map[string]bool{}
	a.timer = nil
	a.mu.Unlock()

	if servers[""] {
		servers = nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), sweepTimeout)
	defer cancel()
	a.svc.sweepRooms(ctx, servers)
}

// sweepRooms removes, from every active room of the given servers (every
// room when servers is nil), each participant who may no longer join it,
// and deletes the room of a channel that no longer exists. An error checking
// someone leaves them in: a database blip must not empty every call, and
// the next sweep checks again.
func (s *voiceService) sweepRooms(ctx context.Context, servers map[string]bool) {
	rooms, err := s.lkClient.ListRooms(ctx, &livekit.ListRoomsRequest{})
	if err != nil {
		slog.Error("voice sweep: list livekit rooms", "err", err)
		return
	}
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
		s.sweepRoom(ctx, room.Name, channelID)
	}
}

func (s *voiceService) sweepRoom(ctx context.Context, room, channelID string) {
	resp, err := s.lkClient.ListParticipants(ctx, &livekit.ListParticipantsRequest{Room: room})
	if err != nil {
		if !isNotFound(err) {
			slog.Error("voice sweep: list participants", "err", err, "room", room)
		}
		return
	}
	for _, p := range resp.Participants {
		allowed, err := s.mayJoin(ctx, strings.TrimPrefix(p.Identity, previewIdentityPrefix), channelID)
		if err != nil {
			slog.Error("voice sweep: check access", "err", err, "user", p.Identity, "channel", channelID)
			continue
		}
		if allowed {
			continue
		}
		_, err = s.lkClient.RemoveParticipant(ctx, &livekit.RoomParticipantIdentity{Room: room, Identity: p.Identity})
		if err != nil && !isNotFound(err) {
			slog.Error("voice sweep: remove participant", "err", err, "user", p.Identity, "room", room)
			continue
		}
		slog.Info("voice sweep: removed participant without access", "user", p.Identity, "room", room)
	}
}

// mayJoin is JoinVoiceChannel's check: a member of the channel's server who
// can see the channel and holds Connect in it.
func (s *voiceService) mayJoin(ctx context.Context, userID, channelID string) (bool, error) {
	_, isMember, err := s.chatStore.GetChannelAndCheckMembership(ctx, channelID, userID)
	if err != nil {
		if isNotFound(err) {
			return false, nil
		}
		return false, err
	}
	if !isMember {
		return false, nil
	}
	ok, err := s.access.HasChannelAccess(ctx, userID, channelID)
	if err != nil || !ok {
		return false, err
	}
	perms, err := s.access.EffectivePermissions(ctx, userID, channelID)
	if err != nil {
		return false, err
	}
	return permissions.Has(perms, permissions.Connect), nil
}

func (s *voiceService) deleteRoom(ctx context.Context, room string) {
	if _, err := s.lkClient.DeleteRoom(ctx, &livekit.DeleteRoomRequest{Room: room}); err != nil && !isNotFound(err) {
		slog.Error("voice sweep: delete room of deleted channel", "err", err, "room", room)
		return
	}
	slog.Info("voice sweep: deleted room of deleted channel", "room", room)
}
