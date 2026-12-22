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
	"github.com/mezalabs/meza/internal/subjects"
)

func (s *chatService) AddChannelMember(ctx context.Context, req *connect.Request[v1.AddChannelMemberRequest]) (*connect.Response[v1.AddChannelMemberResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ChannelId == "" || req.Msg.UserId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("channel_id and user_id are required"))
	}

	// Get the channel.
	ch, err := s.chatStore.GetChannel(ctx, req.Msg.ChannelId)
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("channel not found"))
	}

	// Group DM path: only the creator (dm_initiator_id) can add members.
	if ch.Type == 4 {
		return s.addGroupDMMember(ctx, ch, userID, req.Msg.UserId)
	}

	if s.isDMChannel(ch) {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("cannot modify DM channel members"))
	}

	if err := s.rejectCompanionMemberChange(ctx, ch.ID); err != nil {
		return nil, err
	}

	// Managing who is in a channel needs seeing it: in a private channel,
	// adding yourself would get you its history and key.
	if _, err := s.openChannel(ctx, userID, ch.ID, 0); err != nil {
		return nil, err
	}
	if _, _, _, err := s.requirePermission(ctx, userID, ch.ServerID, permissions.ManageChannels); err != nil {
		return nil, err
	}

	// Verify target user is a server member.
	isMember, err := s.chatStore.IsMember(ctx, req.Msg.UserId, ch.ServerID)
	if err != nil {
		slog.Error("checking target membership", "err", err, "user", req.Msg.UserId, "server", ch.ServerID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if !isMember {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("target user is not a server member"))
	}

	// Idempotent add (ON CONFLICT DO NOTHING).
	if err := s.chatStore.AddChannelMember(ctx, req.Msg.ChannelId, req.Msg.UserId); err != nil {
		slog.Error("adding channel member", "err", err, "channel", req.Msg.ChannelId, "user", req.Msg.UserId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// Membership counts towards their permissions, here and in its text chat.
	s.permCache.InvalidateUser(ctx, req.Msg.UserId, ch.ServerID)

	// Publish channel member add event.
	s.publishChannelMemberEvent(ch, req.Msg.UserId, userID, v1.EventType_EVENT_TYPE_CHANNEL_MEMBER_ADD)
	s.publishCompanionMemberEvent(ctx, ch, req.Msg.UserId, userID, v1.EventType_EVENT_TYPE_CHANNEL_MEMBER_ADD)

	return connect.NewResponse(&v1.AddChannelMemberResponse{}), nil
}

// keepInChannel adds the user to a server channel unless they are in it, and
// tells its members, whose clients then share its key with them.
func (s *chatService) keepInChannel(ctx context.Context, ch *models.Channel, userID string) error {
	isMember, err := s.chatStore.IsChannelMember(ctx, ch.ID, userID)
	if err != nil {
		slog.Error("checking channel membership", "err", err, "channel", ch.ID, "user", userID)
		return connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if isMember {
		return nil
	}
	if err := s.chatStore.AddChannelMember(ctx, ch.ID, userID); err != nil {
		slog.Error("adding channel member", "err", err, "channel", ch.ID, "user", userID)
		return connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	s.permCache.InvalidateUser(ctx, userID, ch.ServerID)
	s.publishChannelMemberEvent(ch, userID, userID, v1.EventType_EVENT_TYPE_CHANNEL_MEMBER_ADD)
	s.publishCompanionMemberEvent(ctx, ch, userID, userID, v1.EventType_EVENT_TYPE_CHANNEL_MEMBER_ADD)
	return nil
}

// addGroupDMMember handles adding a member to a group DM channel.
func (s *chatService) addGroupDMMember(ctx context.Context, ch *models.Channel, callerID, targetID string) (*connect.Response[v1.AddChannelMemberResponse], error) {
	// Only the creator can add members.
	if ch.DMInitiatorID != callerID {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("only the group DM creator can add members"))
	}

	// Check participant cap (10 total).
	count, err := s.chatStore.CountChannelMembers(ctx, ch.ID)
	if err != nil {
		slog.Error("counting group DM members", "err", err, "channel", ch.ID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if count >= 10 {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("group DM is full (maximum 10 participants)"))
	}

	// Nobody in the group, the caller included, may have a block with them.
	members, err := s.chatStore.ListChannelParticipantIDs(ctx, ch.ID)
	if err != nil {
		slog.Error("listing group DM members", "err", err, "channel", ch.ID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if err := s.checkGroupDMBlocks(ctx, []string{targetID}, members); err != nil {
		return nil, err
	}

	// DM privacy check.
	target, err := s.authStore.GetUserByID(ctx, targetID)
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("user not found"))
	}
	if err := s.checkDMPrivacy(ctx, callerID, target); err != nil {
		return nil, err
	}

	// Idempotent add.
	if err := s.chatStore.AddChannelMember(ctx, ch.ID, targetID); err != nil {
		slog.Error("adding group DM member", "err", err, "channel", ch.ID, "user", targetID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// Publish event and refresh subscriptions.
	s.publishChannelMemberEvent(ch, targetID, callerID, v1.EventType_EVENT_TYPE_CHANNEL_MEMBER_ADD)

	// Emit system message to the group DM channel.
	if err := s.publishSystemMessage(ctx, ch.ID, uint32(v1.MessageType_MESSAGE_TYPE_MEMBER_JOIN), MemberEventContent{
		UserID:  targetID,
		ActorID: callerID,
	}); err != nil {
		slog.Warn("system message: group DM member add failed", "channel", ch.ID, "err", err)
	}

	return connect.NewResponse(&v1.AddChannelMemberResponse{}), nil
}

func (s *chatService) RemoveChannelMember(ctx context.Context, req *connect.Request[v1.RemoveChannelMemberRequest]) (*connect.Response[v1.RemoveChannelMemberResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ChannelId == "" || req.Msg.UserId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("channel_id and user_id are required"))
	}

	// Get the channel.
	ch, err := s.chatStore.GetChannel(ctx, req.Msg.ChannelId)
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("channel not found"))
	}

	// Group DM path: creator can remove others, anyone can leave (self-remove).
	if ch.Type == 4 {
		return s.removeGroupDMMember(ctx, ch, userID, req.Msg.UserId)
	}

	if s.isDMChannel(ch) {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("cannot modify DM channel members"))
	}

	if err := s.rejectCompanionMemberChange(ctx, ch.ID); err != nil {
		return nil, err
	}

	// Anyone may leave. Removing someone else needs seeing the channel and
	// ManageChannels.
	if req.Msg.UserId != userID {
		if _, err := s.openChannel(ctx, userID, ch.ID, 0); err != nil {
			return nil, err
		}
		if _, _, _, err := s.requirePermission(ctx, userID, ch.ServerID, permissions.ManageChannels); err != nil {
			return nil, err
		}
	} else {
		// Self-removal: just need to be a server member.
		if err := s.requireMembership(ctx, userID, ch.ServerID); err != nil {
			return nil, err
		}
	}

	// Idempotent remove.
	if err := s.chatStore.RemoveChannelMember(ctx, req.Msg.ChannelId, req.Msg.UserId); err != nil {
		slog.Error("removing channel member", "err", err, "channel", req.Msg.ChannelId, "user", req.Msg.UserId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	s.permCache.InvalidateUser(ctx, req.Msg.UserId, ch.ServerID)

	// Publish event and refresh subscriptions.
	s.publishChannelMemberEvent(ch, req.Msg.UserId, userID, v1.EventType_EVENT_TYPE_CHANNEL_MEMBER_REMOVE)
	s.publishCompanionMemberEvent(ctx, ch, req.Msg.UserId, userID, v1.EventType_EVENT_TYPE_CHANNEL_MEMBER_REMOVE)

	return connect.NewResponse(&v1.RemoveChannelMemberResponse{}), nil
}

// removeGroupDMMember handles removing a member from a group DM.
// The creator can remove others; any member can leave (self-remove).
// The creator cannot leave — they must transfer ownership first (deferred).
func (s *chatService) removeGroupDMMember(ctx context.Context, ch *models.Channel, callerID, targetID string) (*connect.Response[v1.RemoveChannelMemberResponse], error) {
	isSelfLeave := callerID == targetID

	if isSelfLeave {
		// Creator cannot leave without transferring ownership.
		if ch.DMInitiatorID == callerID {
			return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("group DM creator must transfer ownership before leaving"))
		}
		// Leaving twice is fine, but must not tell the group again: nor may
		// someone who was never in it.
		isMember, err := s.chatStore.IsChannelMember(ctx, ch.ID, callerID)
		if err != nil {
			slog.Error("checking group DM membership", "err", err, "channel", ch.ID, "user", callerID)
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
		if !isMember {
			return connect.NewResponse(&v1.RemoveChannelMemberResponse{}), nil
		}
	} else {
		// Only the creator can remove others.
		if ch.DMInitiatorID != callerID {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("only the group DM creator can remove members"))
		}
	}

	// Idempotent remove.
	if err := s.chatStore.RemoveChannelMember(ctx, ch.ID, targetID); err != nil {
		slog.Error("removing group DM member", "err", err, "channel", ch.ID, "user", targetID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// Publish event and refresh subscriptions.
	s.publishChannelMemberEvent(ch, targetID, callerID, v1.EventType_EVENT_TYPE_CHANNEL_MEMBER_REMOVE)

	// Emit system message to the group DM channel.
	content := MemberEventContent{UserID: targetID}
	if callerID != targetID {
		content.ActorID = callerID // removed by another user
	}
	if err := s.publishSystemMessage(ctx, ch.ID, uint32(v1.MessageType_MESSAGE_TYPE_MEMBER_LEAVE), content); err != nil {
		slog.Warn("system message: group DM member remove failed", "channel", ch.ID, "err", err)
	}

	return connect.NewResponse(&v1.RemoveChannelMemberResponse{}), nil
}

// rejectCompanionMemberChange refuses to change the members of a voice
// channel's text chat: they are always the voice channel's.
func (s *chatService) rejectCompanionMemberChange(ctx context.Context, channelID string) error {
	isCompanion, err := s.chatStore.IsVoiceTextCompanion(ctx, channelID)
	if err != nil {
		slog.Error("checking voice text companion for members", "err", err, "channel", channelID)
		return connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if isCompanion {
		return connect.NewError(connect.CodeFailedPrecondition, errors.New("change the members of the parent voice channel; its text channel follows"))
	}
	return nil
}

// publishCompanionMemberEvent publishes the member event for a voice channel's
// text chat too. Clients hand a new member a channel's key on this event, and
// drop a removed member's, and the chat has a key of its own.
func (s *chatService) publishCompanionMemberEvent(ctx context.Context, voice *models.Channel, targetID, actorID string, eventType v1.EventType) {
	if voice.VoiceTextChannelID == "" {
		return
	}
	text, err := s.chatStore.GetChannel(ctx, voice.VoiceTextChannelID)
	if err != nil {
		slog.Error("getting companion channel for member event", "err", err, "companion", voice.VoiceTextChannelID)
		return
	}
	s.publishChannelMemberEvent(text, targetID, actorID, eventType)
}

// publishChannelMemberEvent publishes a channel member add/remove event
// and signals the gateway to refresh subscriptions for the affected user.
func (s *chatService) publishChannelMemberEvent(ch *models.Channel, targetID, actorID string, eventType v1.EventType) {
	now := time.Now()
	memberEvent := &v1.ChannelMemberEvent{
		ChannelId: ch.ID,
		UserId:    targetID,
		ServerId:  ch.ServerID,
		ActorId:   actorID,
	}

	var payload *v1.Event
	switch eventType {
	case v1.EventType_EVENT_TYPE_CHANNEL_MEMBER_ADD:
		payload = &v1.Event{
			Id:        models.NewID(),
			Type:      eventType,
			Timestamp: timestamppb.New(now),
			Payload:   &v1.Event_ChannelMemberAdd{ChannelMemberAdd: memberEvent},
		}
	case v1.EventType_EVENT_TYPE_CHANNEL_MEMBER_REMOVE:
		payload = &v1.Event{
			Id:        models.NewID(),
			Type:      eventType,
			Timestamp: timestamppb.New(now),
			Payload:   &v1.Event_ChannelMemberRemove{ChannelMemberRemove: memberEvent},
		}
	default:
		return
	}

	eventData, err := proto.Marshal(payload)
	if err != nil {
		slog.Error("marshaling event", "err", err)
		return
	}

	if s.isServerlessChannel(ch) {
		// DM/group DM: publish directly to the channel delivery subject.
		s.nc.Publish(subjects.DeliverChannel(ch.ID), eventData)
	} else {
		// Server channel: publish to the server channel subject with privacy prefix.
		privateChID := ""
		if ch.IsPrivate {
			privateChID = ch.ID
		}
		s.nc.Publish(subjects.ServerChannel(ch.ServerID), subjects.EncodeServerChannelEvent(eventData, privateChID))
	}

	userSubject := subjects.UserSubscription(targetID)

	// An added user's gateway only subscribes to the channel after the
	// refresh below, so the event above can't reach them: a group DM or
	// private channel would stay missing until they reloaded. Forward it
	// to them directly (a non-empty payload is delivered, not a refresh).
	// Public server channels already reach them through the server.
	if eventType == v1.EventType_EVENT_TYPE_CHANNEL_MEMBER_ADD && (s.isServerlessChannel(ch) || ch.IsPrivate) {
		if err := s.nc.Publish(userSubject, eventData); err != nil {
			slog.Warn("nats publish failed", "subject", userSubject, "err", err)
		}
	}

	// Signal gateway to refresh channel subscriptions for the affected user.
	s.nc.Publish(userSubject, nil)
}

func (s *chatService) ListChannelMembers(ctx context.Context, req *connect.Request[v1.ListChannelMembersRequest]) (*connect.Response[v1.ListChannelMembersResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ChannelId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("channel_id is required"))
	}

	if _, err := s.openChannel(ctx, userID, req.Msg.ChannelId, 0); err != nil {
		return nil, err
	}

	members, err := s.chatStore.ListChannelMembers(ctx, req.Msg.ChannelId)
	if err != nil {
		slog.Error("listing channel members", "err", err, "channel", req.Msg.ChannelId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	protoMembers := make([]*v1.Member, len(members))
	for i, m := range members {
		protoMembers[i] = memberToProto(m)
	}

	return connect.NewResponse(&v1.ListChannelMembersResponse{
		Members: protoMembers,
	}), nil
}
