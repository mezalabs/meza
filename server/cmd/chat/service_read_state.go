package main

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/notifyprefs"
	"github.com/mezalabs/meza/internal/subjects"
)

func (s *chatService) AckMessage(ctx context.Context, req *connect.Request[v1.AckMessageRequest]) (*connect.Response[v1.AckMessageResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ChannelId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("channel_id is required"))
	}

	// Verify channel exists and user is a member.
	ch, isMember, err := s.chatStore.GetChannelAndCheckMembership(ctx, req.Msg.ChannelId, userID)
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("channel not found"))
	}
	if !isMember {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("not a member of this server"))
	}

	// The answer says how far the channel goes and how much is unread.
	if err := s.requireChannelAccess(ctx, ch, userID); err != nil {
		return nil, err
	}

	messageID := req.Msg.MessageId
	if messageID == "" {
		// Everything so far, for a client that hasn't loaded the channel.
		messageID, err = s.messageStore.LatestMessageID(ctx, req.Msg.ChannelId)
		if err != nil {
			slog.Error("getting latest message", "err", err, "user", userID, "channel", req.Msg.ChannelId)
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
	}

	if messageID != "" {
		// Upsert read state (only advances forward due to WHERE clause).
		if err := s.readStateStore.UpsertReadState(ctx, userID, req.Msg.ChannelId, messageID); err != nil {
			slog.Error("upserting read state", "err", err, "user", userID, "channel", req.Msg.ChannelId)
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
		// Another device may have read further. Announcing this older marker
		// and its count would turn the channel unread again everywhere.
		stored, err := s.readStateStore.GetReadState(ctx, userID, req.Msg.ChannelId)
		if err != nil {
			slog.Error("getting read state", "err", err, "user", userID, "channel", req.Msg.ChannelId)
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
		if stored != nil {
			messageID = stored.LastReadMessageID
		}
	}

	readState := &v1.ReadState{
		ChannelId:         req.Msg.ChannelId,
		LastReadMessageId: messageID,
	}
	unread, err := s.messageStore.UnreadAfter(ctx, req.Msg.ChannelId, messageID, userID)
	if err != nil {
		slog.Error("counting unread messages", "err", err, "user", userID, "channel", req.Msg.ChannelId)
		// Non-fatal: return 0 count rather than failing the RPC.
	} else {
		readState.UnreadCount = unread.Count
		if mentions, err := s.countMentions(ctx, ch, userID, unread); err != nil {
			slog.Error("counting unread mentions", "err", err, "user", userID, "channel", req.Msg.ChannelId)
		} else {
			readState.MentionCount = &mentions
		}
	}

	// Publish read state update to the user's personal NATS subject
	// so all their connected devices get the update.
	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_READ_STATE_UPDATE,
		Timestamp: timestamppb.Now(),
		Payload:   &v1.Event_ReadStateUpdate{ReadStateUpdate: readState},
	}
	eventData, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling read state event", "err", err)
	} else {
		s.nc.Publish(subjects.UserReadState(userID), eventData)
	}

	return connect.NewResponse(&v1.AckMessageResponse{ReadState: readState}), nil
}

// countMentions says how many of the unread messages count as mentions of the
// user. It reads settings and roles only when the answer depends on them;
// usually an acknowledgement leaves nothing unread.
func (s *chatService) countMentions(ctx context.Context, ch *models.Channel, userID string, unread models.Unread) (int32, error) {
	isDM := ch.ServerID == ""
	if unread.Count == 0 || (!isDM && len(unread.Mentions) == 0) {
		return 0, nil
	}
	scoped, err := s.notificationPrefStore.GetScopedPreferencesForUsers(ctx, []string{userID}, ch.ServerID, ch.ChannelGroupID, ch.ID)
	if err != nil {
		return 0, err
	}
	var prefs notifyprefs.Scoped
	if p := scoped[userID]; p != nil {
		prefs = *p
	}
	var roleIDs []string
	if slices.ContainsFunc(unread.Mentions, func(m models.UnreadMention) bool { return len(m.RoleIDs) > 0 }) && !isDM {
		member, err := s.chatStore.GetMember(ctx, userID, ch.ServerID)
		if err != nil {
			return 0, err
		}
		roleIDs = member.RoleIDs
	}
	return notifyprefs.CountMentions(notifyprefs.Resolve(prefs, time.Now()), isDM, roleIDs, unread), nil
}
