package main

import (
	"context"
	"errors"
	"log/slog"

	"connectrpc.com/connect"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
)

// openedChannel is a channel its caller may see. Only openChannel makes one, so
// having it means the checks were done.
type openedChannel struct {
	*models.Channel
	svc           *chatService
	userID        string
	rulesRequired bool
	resolved      *int64 // the caller's permissions, once something needed them
}

// openChannel loads a channel for its caller, or returns the error to answer
// with:
//
//   - NotFound if there is no such channel;
//   - PermissionDenied if they are not in its server, or not in the DM;
//   - PermissionDenied if they can't see it, by the channel access rule
//     (store.ChannelPermissionStore);
//   - PermissionDenied if they lack perm there. Pass 0 to only need to see it.
//
// In a DM everyone taking part may do anything: perm is not checked, and it is
// up to the caller whether the other person is blocked or has yet to accept.
func (s *chatService) openChannel(ctx context.Context, userID, channelID string, perm int64) (*openedChannel, error) {
	view, err := s.channelAccess.GetChannelView(ctx, channelID, userID)
	if err != nil {
		if !errors.Is(err, store.ErrNotFound) {
			slog.Error("opening channel", "err", err, "user", userID, "channel", channelID)
		}
		return nil, connect.NewError(connect.CodeNotFound, errors.New("channel not found"))
	}
	if !view.Member {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("not a member of this server"))
	}

	ch := &openedChannel{Channel: view.Channel, svc: s, userID: userID, rulesRequired: view.RulesRequired}
	canSee := view.PrivateAccess
	switch {
	case s.isServerlessChannel(ch.Channel):
		return ch, nil
	case !ch.IsPrivate:
		if canSee, err = ch.can(ctx, permissions.ViewChannel); err != nil {
			return nil, err
		}
	}
	if !canSee {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("no access to this channel"))
	}
	if perm != 0 {
		if err := ch.require(ctx, perm); err != nil {
			return nil, err
		}
	}
	return ch, nil
}

// permissions returns what the caller may do in the channel: 0 in a DM, where
// permissions don't apply.
func (ch *openedChannel) permissions(ctx context.Context) (int64, error) {
	if ch.ServerID == "" {
		return 0, nil
	}
	if ch.resolved == nil {
		perms, err := ch.svc.resolvePermissions(ctx, ch.userID, ch.ServerID, ch.ID)
		if err != nil {
			return 0, err
		}
		ch.resolved = &perms
	}
	return *ch.resolved, nil
}

// can reports whether the caller holds perm in the channel. Nobody does in a DM.
func (ch *openedChannel) can(ctx context.Context, perm int64) (bool, error) {
	perms, err := ch.permissions(ctx)
	return err == nil && permissions.Has(perms, perm), err
}

// require fails unless the caller holds perm in the channel, or it is a DM.
func (ch *openedChannel) require(ctx context.Context, perm int64) error {
	if ch.ServerID == "" {
		return nil
	}
	ok, err := ch.can(ctx, perm)
	if err != nil {
		return err
	}
	if !ok {
		return connect.NewError(connect.CodePermissionDenied, errors.New(missingPermission(perm)))
	}
	return nil
}

// rulesAcknowledged reports whether the caller has acknowledged the server's
// rules, or doesn't need to.
func (ch *openedChannel) rulesAcknowledged(ctx context.Context) (bool, error) {
	return ch.svc.checkRulesAcknowledged(ctx, ch.userID, ch.ServerID, ch.rulesRequired)
}

// visibleChannelIDs returns the IDs of the server's channels the user can see,
// by the same rule as openChannel.
func (s *chatService) visibleChannelIDs(ctx context.Context, userID, serverID string) (map[string]bool, error) {
	visible, err := s.chatStore.ListChannels(ctx, serverID, userID)
	if err != nil {
		slog.Error("listing visible channels", "err", err, "user", userID, "server", serverID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	ids := make(map[string]bool, len(visible))
	for _, ch := range visible {
		ids[ch.ID] = true
	}
	return ids, nil
}

// missingPermission is what someone without perm is told.
func missingPermission(perm int64) string {
	switch perm {
	case permissions.SendMessages:
		return "missing SendMessages permission"
	case permissions.AttachFiles:
		return "missing AttachFiles permission"
	case permissions.AddReactions:
		return "missing AddReactions permission"
	case permissions.ReadMessageHistory:
		return "missing ReadMessageHistory permission"
	case permissions.ManageWebhooks:
		return "missing ManageWebhooks permission"
	}
	return "missing permission"
}
