package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/subjects"
)

// maxMuteDuration bounds a timed mute. The client offers up to 24 hours or
// "until I turn it back on" (no end time); anything longer is a mistake.
const maxMuteDuration = 366 * 24 * time.Hour

func prefToProto(p *models.NotificationPreference) *v1.NotificationPreference {
	pb := &v1.NotificationPreference{
		ScopeType:        p.ScopeType,
		ScopeId:          p.ScopeID,
		Level:            p.Level,
		Muted:            p.Muted,
		SuppressEveryone: p.SuppressEveryone,
		SuppressRoles:    p.SuppressRoles,
		MobilePush:       p.MobilePush,
	}
	if p.Muted && p.MuteEndsAt != nil {
		pb.MuteEndsAt = timestamppb.New(*p.MuteEndsAt)
	}
	return pb
}

func (s *notificationService) GetNotificationPreferences(
	ctx context.Context,
	_ *connect.Request[v1.GetNotificationPreferencesRequest],
) (*connect.Response[v1.GetNotificationPreferencesResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, fmt.Errorf("not authenticated"))
	}

	prefs, err := s.prefStore.GetPreferences(ctx, userID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("get preferences: %w", err))
	}

	pbPrefs := make([]*v1.NotificationPreference, len(prefs))
	for i, p := range prefs {
		pbPrefs[i] = prefToProto(p)
	}
	return connect.NewResponse(&v1.GetNotificationPreferencesResponse{Preferences: pbPrefs}), nil
}

func (s *notificationService) UpdateNotificationPreference(
	ctx context.Context,
	req *connect.Request[v1.UpdateNotificationPreferenceRequest],
) (*connect.Response[v1.UpdateNotificationPreferenceResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, fmt.Errorf("not authenticated"))
	}
	msg := req.Msg

	if err := s.checkScope(ctx, userID, msg.ScopeType, msg.ScopeId); err != nil {
		return nil, err
	}

	current, err := s.prefStore.GetPreference(ctx, userID, msg.ScopeType, msg.ScopeId)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("get preference: %w", err))
	}
	if current == nil {
		current = &models.NotificationPreference{
			UserID:     userID,
			ScopeType:  msg.ScopeType,
			ScopeID:    msg.ScopeId,
			MobilePush: true,
		}
	}

	next, err := applyPreferenceUpdate(current, msg, time.Now())
	if err != nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, err)
	}

	if next.IsDefault() {
		err = s.prefStore.DeletePreference(ctx, userID, next.ScopeType, next.ScopeID)
	} else {
		err = s.prefStore.UpsertPreference(ctx, next)
	}
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("save preference: %w", err))
	}

	pb := prefToProto(next)
	s.publishPreferenceUpdate(userID, pb)
	return connect.NewResponse(&v1.UpdateNotificationPreferenceResponse{Preference: pb}), nil
}

// checkScope validates the scope and that the caller may set preferences on
// it: a member of the server, of the category's server, or of the channel
// (a DM participant for DMs and group DMs).
func (s *notificationService) checkScope(ctx context.Context, userID, scopeType, scopeID string) error {
	invalid := func(format string, a ...any) error {
		return connect.NewError(connect.CodeInvalidArgument, fmt.Errorf(format, a...))
	}
	switch scopeType {
	case models.NotifyScopeGlobal:
		if scopeID != "" {
			return invalid("global scope takes no scope_id")
		}
		return nil
	case models.NotifyScopeServer, models.NotifyScopeCategory, models.NotifyScopeChannel:
		if scopeID == "" {
			return invalid("%s scope needs a scope_id", scopeType)
		}
	default:
		return invalid("invalid scope_type %q", scopeType)
	}

	notFound := connect.NewError(connect.CodeNotFound, fmt.Errorf("%s not found", scopeType))
	switch scopeType {
	case models.NotifyScopeServer:
		if _, err := s.chatStore.GetMember(ctx, userID, scopeID); err != nil {
			return notFound
		}
	case models.NotifyScopeCategory:
		group, err := s.groupStore.GetChannelGroup(ctx, scopeID)
		if err != nil || group == nil {
			return notFound
		}
		if _, err := s.chatStore.GetMember(ctx, userID, group.ServerID); err != nil {
			return notFound
		}
	case models.NotifyScopeChannel:
		_, isMember, err := s.chatStore.GetChannelAndCheckMembership(ctx, scopeID, userID)
		if err != nil || !isMember {
			return notFound
		}
	}
	return nil
}

// applyPreferenceUpdate returns cur with the request's set fields applied.
// Unset fields keep their stored values, so an older client that only sends
// a level cannot clear a mute or the server flags.
func applyPreferenceUpdate(cur *models.NotificationPreference, msg *v1.UpdateNotificationPreferenceRequest, now time.Time) (*models.NotificationPreference, error) {
	next := *cur
	isGlobal := cur.ScopeType == models.NotifyScopeGlobal
	isServer := cur.ScopeType == models.NotifyScopeServer

	if msg.Level != nil {
		switch lvl := msg.GetLevel(); lvl {
		case "", models.NotifyLevelAll, models.NotifyLevelMentionsOnly, models.NotifyLevelNothing:
			next.Level = lvl
		default:
			return nil, fmt.Errorf("invalid level %q", lvl)
		}
		// "all" is the global default; store it as no row.
		if isGlobal && next.Level == models.NotifyLevelAll {
			next.Level = ""
		}
	}

	if msg.Muted != nil {
		if isGlobal {
			return nil, errors.New("the global scope cannot be muted")
		}
		next.Muted = msg.GetMuted()
		next.MuteEndsAt = nil
		if next.Muted && msg.MuteEndsAt != nil {
			if err := msg.MuteEndsAt.CheckValid(); err != nil {
				return nil, fmt.Errorf("invalid mute_ends_at: %w", err)
			}
			end := msg.MuteEndsAt.AsTime()
			if !end.After(now) {
				return nil, errors.New("mute_ends_at must be in the future")
			}
			if end.Sub(now) > maxMuteDuration {
				return nil, errors.New("mute_ends_at is too far ahead; omit it to mute until unmuted")
			}
			next.MuteEndsAt = &end
		}
	}

	if msg.SuppressEveryone != nil || msg.SuppressRoles != nil || msg.MobilePush != nil {
		if !isServer {
			return nil, errors.New("suppress_everyone, suppress_roles and mobile_push apply to the server scope only")
		}
		if msg.SuppressEveryone != nil {
			next.SuppressEveryone = msg.GetSuppressEveryone()
		}
		if msg.SuppressRoles != nil {
			next.SuppressRoles = msg.GetSuppressRoles()
		}
		if msg.MobilePush != nil {
			next.MobilePush = msg.GetMobilePush()
		}
	}

	// An expired timed mute is the same as no mute; drop it so the row can go.
	if next.Muted && next.MuteEndsAt != nil && !next.MuteEndsAt.After(now) {
		next.Muted, next.MuteEndsAt = false, nil
	}
	return &next, nil
}

// publishPreferenceUpdate tells the user's other devices about the change.
func (s *notificationService) publishPreferenceUpdate(userID string, pref *v1.NotificationPreference) {
	data, err := proto.Marshal(&v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_NOTIFICATION_PREFERENCE_UPDATE,
		Timestamp: timestamppb.Now(),
		Payload: &v1.Event_NotificationPreferenceUpdate{
			NotificationPreferenceUpdate: &v1.NotificationPreferenceUpdateEvent{Preference: pref},
		},
	})
	if err != nil {
		slog.Error("marshal notification preference event", "err", err)
		return
	}
	if s.publish != nil {
		s.publish(subjects.UserSubscription(userID), data)
		return
	}
	if s.nc == nil {
		return
	}
	if err := s.nc.Publish(subjects.UserSubscription(userID), data); err != nil {
		slog.Error("publish notification preference event", "err", err, "user", userID)
	}
}
