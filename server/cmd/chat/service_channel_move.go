package main

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/protoconv"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
)

// MoveChannel places a channel in a category (or none) at a given spot and
// renumbers the server's channel positions. Like UpdateChannel it needs
// ManageChannels, and ManageRoles when a synced channel leaves its category
// for none, because that copies the category's overrides onto the channel.
func (s *chatService) MoveChannel(ctx context.Context, req *connect.Request[v1.MoveChannelRequest]) (*connect.Response[v1.MoveChannelResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ChannelId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("channel_id is required"))
	}

	opened, err := s.openChannel(ctx, userID, req.Msg.ChannelId, 0)
	if err != nil {
		return nil, err
	}
	ch := opened.Channel
	if s.isServerlessChannel(ch) {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("cannot move DM channels"))
	}

	_, perms, _, permErr := s.requirePermission(ctx, userID, ch.ServerID, permissions.ManageChannels)
	if permErr != nil {
		return nil, permErr
	}
	mayCopyOverrides := permissions.Has(perms, permissions.ManageRoles)
	// Nor may it go into a category, or next to a channel, they can't see.
	if req.Msg.ChannelGroupId != "" && req.Msg.ChannelGroupId != ch.ChannelGroupID {
		if err := s.requireCategoryAccess(ctx, userID, ch.ServerID, req.Msg.ChannelGroupId); err != nil {
			return nil, err
		}
	}
	if before := req.Msg.GetBeforeChannelId(); before != "" {
		if _, err := s.openChannel(ctx, userID, before, 0); err != nil {
			return nil, err
		}
	}

	moved, err := s.chatStore.MoveChannel(ctx, ch.ServerID, req.Msg.ChannelId, req.Msg.ChannelGroupId, req.Msg.GetBeforeChannelId(), mayCopyOverrides)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrMoveNeedsOverrideCopy):
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("moving a synced channel out of its category needs Manage Roles"))
		case errors.Is(err, store.ErrInvalidChannelMove):
			return nil, connect.NewError(connect.CodeInvalidArgument, err)
		case errors.Is(err, store.ErrNotFound):
			return nil, connect.NewError(connect.CodeNotFound, err)
		}
		slog.Error("moving channel", "err", err, "user", userID, "channel", req.Msg.ChannelId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// A channel that changed category now inherits another category's
	// overrides, so its cached permissions are stale.
	regrouped := false
	for _, c := range moved {
		if c.ID == ch.ID || c.ID == ch.VoiceTextChannelID {
			if c.ChannelGroupID != ch.ChannelGroupID {
				s.permCache.InvalidateChannel(ctx, c.ID)
				regrouped = true
			}
		}
	}
	if regrouped {
		s.publishAccessChanged(ch.ServerID)
	}

	// Every channel whose place changed goes to those who can see it, and
	// the caller is answered with those they can.
	for _, c := range moved {
		s.publishChannelUpdate(c)
		// A new category can change who sees the channel; channelChanges
		// leaves the reordering out.
		if c.ID == ch.ID {
			e := channelAuditEntry(c, userID, auditChannelUpdate)
			e.Changes = channelChanges(ch, c)
			s.auditIfChanged(ctx, e)
		}
	}
	sees, err := s.visibleChannelIDs(ctx, userID, ch.ServerID)
	if err != nil {
		return nil, err
	}
	var out []*v1.Channel
	for _, c := range moved {
		if sees[c.ID] {
			out = append(out, protoconv.Channel(c))
		}
	}
	return connect.NewResponse(&v1.MoveChannelResponse{Channels: out}), nil
}

// publishCompanionUpdate broadcasts CHANNEL_UPDATE for a voice channel's text
// chat, after a change that the chat took from the voice channel.
func (s *chatService) publishCompanionUpdate(ctx context.Context, voice *models.Channel) {
	if voice.VoiceTextChannelID == "" {
		return
	}
	text, err := s.chatStore.GetChannel(ctx, voice.VoiceTextChannelID)
	if err != nil {
		slog.Error("getting companion channel for update event", "err", err, "companion", voice.VoiceTextChannelID)
		return
	}
	s.publishChannelUpdate(text)
}

// invalidateChannelPermissions drops a channel's cached permissions, and those
// of its text chat if it is a voice channel.
func (s *chatService) invalidateChannelPermissions(ctx context.Context, ch *models.Channel) {
	s.permCache.InvalidateChannel(ctx, ch.ID)
	if ch.VoiceTextChannelID != "" {
		s.permCache.InvalidateChannel(ctx, ch.VoiceTextChannelID)
	}
}

// publishChannelUpdate broadcasts CHANNEL_UPDATE for a server channel. The
// gateways send it only to members who can see the channel.
func (s *chatService) publishChannelUpdate(c *models.Channel) {
	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_CHANNEL_UPDATE,
		Timestamp: timestamppb.New(time.Now()),
		Payload: &v1.Event_ChannelUpdate{
			ChannelUpdate: protoconv.Channel(c),
		},
	}
	eventData, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling event", "err", err)
		return
	}
	privateChID := ""
	if c.IsPrivate {
		privateChID = c.ID
	}
	s.nc.Publish(subjects.ServerChannel(c.ServerID), subjects.EncodeServerChannelEvent(eventData, privateChID))
}
