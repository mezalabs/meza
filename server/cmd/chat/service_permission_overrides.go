package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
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

func errTargetNotMember() error {
	return connect.NewError(connect.CodeInvalidArgument, errors.New("target user is not a member of this server"))
}

func permissionOverrideToProto(o *models.PermissionOverride) *v1.PermissionOverride {
	targetID := o.ChannelGroupID
	if targetID == "" {
		targetID = o.ChannelID
	}
	return &v1.PermissionOverride{
		Id:       o.ID,
		TargetId: targetID,
		RoleId:   o.RoleID,
		UserId:   o.UserID,
		Allow:    o.Allow,
		Deny:     o.Deny,
	}
}

// resolveTargetServerID looks up the server that owns the given target (channel group or channel).
func (s *chatService) resolveTargetServerID(ctx context.Context, targetID string) (serverID string, isGroup bool, err error) {
	// Try channel group first.
	group, gErr := s.channelGroupStore.GetChannelGroup(ctx, targetID)
	if gErr == nil {
		return group.ServerID, true, nil
	}
	// Propagate real DB errors (not "not found").
	if !errors.Is(gErr, store.ErrNotFound) {
		return "", false, fmt.Errorf("lookup channel group %s: %w", targetID, gErr)
	}
	// Try channel.
	ch, cErr := s.chatStore.GetChannel(ctx, targetID)
	if cErr == nil {
		return ch.ServerID, false, nil
	}
	if !errors.Is(cErr, store.ErrNotFound) {
		return "", false, fmt.Errorf("lookup channel %s: %w", targetID, cErr)
	}
	return "", false, errors.New("target not found")
}

// openOverrideTarget checks that the caller can see a category or channel, as
// they must to look at or change its overrides. A DM has none, and answers as a
// target that doesn't exist. It returns the channel, or nil for a category.
func (s *chatService) openOverrideTarget(ctx context.Context, userID, targetID, serverID string, isGroup bool) (*models.Channel, error) {
	if serverID == "" {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("target not found"))
	}
	if isGroup {
		return nil, s.requireCategoryAccess(ctx, userID, serverID, targetID)
	}
	ch, err := s.openChannel(ctx, userID, targetID, 0)
	if err != nil {
		return nil, err
	}
	return ch.Channel, nil
}

// refuseOwnLockout fails if changing the overrides of a channel or category
// would leave the caller unable to see it: change gets the target's overrides
// and returns them as they would be. ch is the channel, or nil for a category.
// The owner and administrators (callerPerms, from requirePermission) see
// everything, and membership, not overrides, shows a private channel.
func (s *chatService) refuseOwnLockout(ctx context.Context, userID, serverID string, callerPerms int64, ch *models.Channel, targetID string, change func([]*models.PermissionOverride) []*models.PermissionOverride) error {
	if permissions.Has(callerPerms, permissions.Administrator) || ch != nil && ch.IsPrivate {
		return nil
	}
	list := func(id string) ([]*models.PermissionOverride, error) {
		overrides, err := s.permissionOverrideStore.ListOverridesByTarget(ctx, id)
		if err != nil {
			slog.Error("listing overrides", "err", err, "target", id)
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
		return overrides, nil
	}
	target, err := list(targetID)
	if err != nil {
		return err
	}
	group, channel, what := change(target), []*models.PermissionOverride(nil), "category"
	if ch != nil {
		channel, group, what = group, nil, "channel"
		if ch.ChannelGroupID != "" {
			if group, err = list(ch.ChannelGroupID); err != nil {
				return err
			}
		}
	}
	base, err := s.channelAccess.PermissionInput(ctx, userID, serverID, "")
	if err != nil {
		slog.Error("getting permissions for lockout check", "err", err, "user", userID, "server", serverID)
		return connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if permissions.Has(permissions.ResolveEffective(base.WithOverrides(serverID, userID, group, channel), time.Now().Unix()), permissions.ViewChannel) {
		return nil
	}
	return connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("this change would remove your own access to the %s", what))
}

// refuseLosingPublicChannel fails if making the private channel ch public,
// and moving it to the category channelGroupID if that is set, would leave
// the caller unable to see it. UpdateChannelPrivacy removes @everyone's
// override; a synced channel leaving its category gets a copy of the
// category's overrides it has none of itself.
func (s *chatService) refuseLosingPublicChannel(ctx context.Context, userID string, callerPerms int64, ch *models.Channel, channelGroupID *string) error {
	public := *ch
	public.IsPrivate = false
	var snapshot []*models.PermissionOverride
	if channelGroupID != nil {
		public.ChannelGroupID = *channelGroupID
		if public.ChannelGroupID == "" && ch.ChannelGroupID != "" && ch.PermissionsSynced {
			var err error
			if snapshot, err = s.permissionOverrideStore.ListOverridesByTarget(ctx, ch.ChannelGroupID); err != nil {
				slog.Error("listing category overrides", "err", err, "group", ch.ChannelGroupID)
				return connect.NewError(connect.CodeInternal, errors.New("internal error"))
			}
		}
	}
	return s.refuseOwnLockout(ctx, userID, ch.ServerID, callerPerms, &public, ch.ID, func(overrides []*models.PermissionOverride) []*models.PermissionOverride {
		overrides = withoutOverride(overrides, ch.ServerID, "")
		for _, o := range snapshot {
			if !slices.ContainsFunc(overrides, func(c *models.PermissionOverride) bool { return c.RoleID == o.RoleID && c.UserID == o.UserID }) {
				overrides = append(overrides, o)
			}
		}
		return overrides
	})
}

// withoutOverride returns overrides without the one for the role or user.
func withoutOverride(overrides []*models.PermissionOverride, roleID, userID string) []*models.PermissionOverride {
	return slices.DeleteFunc(slices.Clone(overrides), func(o *models.PermissionOverride) bool {
		return o.RoleID == roleID && o.UserID == userID
	})
}

func (s *chatService) SetPermissionOverride(ctx context.Context, req *connect.Request[v1.SetPermissionOverrideRequest]) (*connect.Response[v1.SetPermissionOverrideResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.TargetId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("target_id is required"))
	}

	// Exactly one of role_id or user_id must be provided.
	isRoleOverride := req.Msg.RoleId != ""
	isUserOverride := req.Msg.UserId != ""
	if isRoleOverride == isUserOverride {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("exactly one of role_id or user_id is required"))
	}

	// Validate only channel-scoped bits are used.
	if !permissions.ValidateChannelScoped(req.Msg.Allow) {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("allow contains invalid permission bits"))
	}
	if !permissions.ValidateChannelScoped(req.Msg.Deny) {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("deny contains invalid permission bits"))
	}

	serverID, isGroup, err := s.resolveTargetServerID(ctx, req.Msg.TargetId)
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("target not found"))
	}
	target, err := s.openOverrideTarget(ctx, userID, req.Msg.TargetId, serverID, isGroup)
	if err != nil {
		return nil, err
	}

	if !isGroup {
		isCompanion, compErr := s.chatStore.IsVoiceTextCompanion(ctx, req.Msg.TargetId)
		if compErr != nil {
			slog.Error("checking voice text companion for override", "err", compErr, "target", req.Msg.TargetId)
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
		if isCompanion {
			return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("set overrides on the parent voice channel; they are mirrored automatically"))
		}
	}

	callerPos, callerPerms, srv, permErr := s.requirePermission(ctx, userID, serverID, permissions.ManageRoles)
	if permErr != nil {
		return nil, permErr
	}

	override := &models.PermissionOverride{
		ID:    models.NewID(),
		Allow: req.Msg.Allow,
		Deny:  req.Msg.Deny,
	}
	if isGroup {
		override.ChannelGroupID = req.Msg.TargetId
	} else {
		override.ChannelID = req.Msg.TargetId
	}

	if isRoleOverride {
		// Hierarchy check: caller must outrank the target role.
		role, err := s.roleStore.GetRole(ctx, req.Msg.RoleId)
		if err != nil {
			return nil, connect.NewError(connect.CodeNotFound, errors.New("role not found"))
		}
		if role.ServerID != serverID {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("role does not belong to this server"))
		}
		if callerPos <= role.Position {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot set overrides for a role at or above your position"))
		}
		override.RoleID = req.Msg.RoleId
	} else {
		// User override: verify target is a server member. SetOverride checks
		// again as it writes, for a target leaving in between.
		if err := s.requireMembership(ctx, req.Msg.UserId, serverID); err != nil {
			return nil, errTargetNotMember()
		}
		// Cannot target server owner (they already have all permissions).
		if req.Msg.UserId == srv.OwnerID {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("cannot set overrides for the server owner"))
		}
		// Hierarchy check: caller's max role position must exceed target user's max role position.
		targetMaxPos, err := s.getUserMaxRolePosition(ctx, req.Msg.UserId, serverID)
		if err != nil {
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
		if callerPos <= targetMaxPos && userID != srv.OwnerID {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot set overrides for a user at or above your role position"))
		}
		override.UserID = req.Msg.UserId
	}

	// Escalation check: cannot allow or deny permissions the caller does not have (owners exempt).
	if userID != srv.OwnerID {
		effectiveCallerPerms := callerPerms
		if permissions.Has(callerPerms, permissions.Administrator) {
			effectiveCallerPerms = permissions.AllPermissions
		}
		escalatedAllow := req.Msg.Allow & ^effectiveCallerPerms
		if escalatedAllow != 0 {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot allow permissions you do not have"))
		}
		escalatedDeny := req.Msg.Deny & ^effectiveCallerPerms
		if escalatedDeny != 0 {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot deny permissions you do not have"))
		}
	}

	if err := s.refuseOwnLockout(ctx, userID, serverID, callerPerms, target, req.Msg.TargetId, func(overrides []*models.PermissionOverride) []*models.PermissionOverride {
		return append(withoutOverride(overrides, override.RoleID, override.UserID), override)
	}); err != nil {
		return nil, err
	}

	prior := s.findOverride(ctx, req.Msg.TargetId, override.RoleID, override.UserID)
	created, err := s.permissionOverrideStore.SetOverride(ctx, override)
	if errors.Is(err, store.ErrNotFound) { // the target left since the check above, and nothing was denied
		return nil, errTargetNotMember()
	}
	if err != nil {
		slog.Error("setting permission override", "err", err, "user", userID, "target", req.Msg.TargetId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if c := overrideChanges(prior, created); len(c) > 0 {
		s.audit(ctx, overrideAuditEntry(serverID, userID, auditOverrideUpdate, target, req.Msg.TargetId, override.RoleID, override.UserID, c))
	}

	// Unsync the channel if it was previously synced with its category.
	if !isGroup && override.ChannelID != "" {
		targetCh, chErr := s.chatStore.GetChannel(ctx, override.ChannelID)
		if chErr == nil {
			// If channel was synced, mark as unsynced and emit CHANNEL_UPDATE.
			if targetCh.PermissionsSynced {
				if err := s.chatStore.SetPermissionsSynced(ctx, override.ChannelID, false); err != nil {
					slog.Error("unsyncing channel permissions", "err", err, "channel", override.ChannelID)
				} else {
					targetCh.PermissionsSynced = false
					chEvent := &v1.Event{
						Id:        models.NewID(),
						Type:      v1.EventType_EVENT_TYPE_CHANNEL_UPDATE,
						Timestamp: timestamppb.New(time.Now()),
						Payload: &v1.Event_ChannelUpdate{
							ChannelUpdate: protoconv.Channel(targetCh),
						},
					}
					if eventData, mErr := proto.Marshal(chEvent); mErr == nil {
						privateChID := ""
						if targetCh.IsPrivate {
							privateChID = targetCh.ID
						}
						s.nc.Publish(subjects.ServerChannel(targetCh.ServerID), subjects.EncodeServerChannelEvent(eventData, privateChID))
					}
				}
			}
		}
	}

	// Invalidate permission cache for entire server (override change affects all members with this role).
	s.permCache.InvalidateServer(ctx, serverID)

	// Publish PERMISSION_OVERRIDE_UPDATE event.
	now := time.Now()
	overrideEvent := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_PERMISSION_OVERRIDE_UPDATE,
		Timestamp: timestamppb.New(now),
		Payload: &v1.Event_PermissionOverrideUpdate{
			PermissionOverrideUpdate: &v1.PermissionOverrideUpdateEvent{
				Override: permissionOverrideToProto(created),
				ServerId: serverID,
			},
		},
	}
	if data, err := proto.Marshal(overrideEvent); err == nil {
		s.nc.Publish(subjects.ServerRole(serverID), data)
	}

	// Publish PERMISSIONS_UPDATED signal.
	s.publishPermissionsUpdated(serverID)

	return connect.NewResponse(&v1.SetPermissionOverrideResponse{
		PermissionOverride: permissionOverrideToProto(created),
	}), nil
}

func (s *chatService) DeletePermissionOverride(ctx context.Context, req *connect.Request[v1.DeletePermissionOverrideRequest]) (*connect.Response[v1.DeletePermissionOverrideResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.TargetId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("target_id is required"))
	}

	// Exactly one of role_id or user_id must be provided.
	isRoleOverride := req.Msg.RoleId != ""
	isUserOverride := req.Msg.UserId != ""
	if isRoleOverride == isUserOverride {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("exactly one of role_id or user_id is required"))
	}

	serverID, isGroup, err := s.resolveTargetServerID(ctx, req.Msg.TargetId)
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("target not found"))
	}
	target, err := s.openOverrideTarget(ctx, userID, req.Msg.TargetId, serverID, isGroup)
	if err != nil {
		return nil, err
	}

	if !isGroup {
		isCompanion, compErr := s.chatStore.IsVoiceTextCompanion(ctx, req.Msg.TargetId)
		if compErr != nil {
			slog.Error("checking voice text companion for override deletion", "err", compErr, "target", req.Msg.TargetId)
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
		if isCompanion {
			return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("delete overrides on the parent voice channel; they are mirrored automatically"))
		}
	}

	callerPos, callerPerms, srv, permErr := s.requirePermission(ctx, userID, serverID, permissions.ManageRoles)
	if permErr != nil {
		return nil, permErr
	}
	if err := s.refuseOwnLockout(ctx, userID, serverID, callerPerms, target, req.Msg.TargetId, func(overrides []*models.PermissionOverride) []*models.PermissionOverride {
		return withoutOverride(overrides, req.Msg.RoleId, req.Msg.UserId)
	}); err != nil {
		return nil, err
	}
	prior := s.findOverride(ctx, req.Msg.TargetId, req.Msg.RoleId, req.Msg.UserId)

	if isRoleOverride {
		// Hierarchy check: caller must outrank the target role.
		role, err := s.roleStore.GetRole(ctx, req.Msg.RoleId)
		if err != nil {
			return nil, connect.NewError(connect.CodeNotFound, errors.New("role not found"))
		}
		if role.ServerID != serverID {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("role does not belong to this server"))
		}
		if callerPos <= role.Position {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot delete overrides for a role at or above your position"))
		}

		if err := s.permissionOverrideStore.DeleteOverride(ctx, req.Msg.TargetId, req.Msg.RoleId); err != nil {
			slog.Error("deleting permission override", "err", err, "user", userID, "target", req.Msg.TargetId)
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
	} else {
		// User override: hierarchy check against target user's max role.
		if req.Msg.UserId == srv.OwnerID {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("cannot delete overrides for the server owner"))
		}
		targetMaxPos, err := s.getUserMaxRolePosition(ctx, req.Msg.UserId, serverID)
		if err != nil {
			// Member may have left — tolerate and allow deletion.
			if !errors.Is(err, store.ErrNotFound) {
				return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
			}
		} else if callerPos <= targetMaxPos && userID != srv.OwnerID {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot delete overrides for a user at or above your role position"))
		}

		if err := s.permissionOverrideStore.DeleteOverrideByUser(ctx, req.Msg.TargetId, req.Msg.UserId); err != nil {
			slog.Error("deleting user permission override", "err", err, "user", userID, "target", req.Msg.TargetId)
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
	}

	// Invalidate permission cache for entire server (override deletion affects all members with this role).
	s.permCache.InvalidateServer(ctx, serverID)
	if prior != nil {
		s.audit(ctx, overrideAuditEntry(serverID, userID, auditOverrideDelete, target, req.Msg.TargetId, req.Msg.RoleId, req.Msg.UserId, overrideChanges(prior, nil)))
	}

	// Publish PERMISSION_OVERRIDE_DELETE event.
	now := time.Now()
	deleteEvent := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_PERMISSION_OVERRIDE_DELETE,
		Timestamp: timestamppb.New(now),
		Payload: &v1.Event_PermissionOverrideDelete{
			PermissionOverrideDelete: &v1.PermissionOverrideDeleteEvent{
				TargetId: req.Msg.TargetId,
				ServerId: serverID,
			},
		},
	}
	if data, err := proto.Marshal(deleteEvent); err == nil {
		s.nc.Publish(subjects.ServerRole(serverID), data)
	}

	// Publish PERMISSIONS_UPDATED signal.
	s.publishPermissionsUpdated(serverID)

	return connect.NewResponse(&v1.DeletePermissionOverrideResponse{}), nil
}

func (s *chatService) SyncChannelPermissions(ctx context.Context, req *connect.Request[v1.SyncChannelPermissionsRequest]) (*connect.Response[v1.SyncChannelPermissionsResponse], error) {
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
	if ch.ChannelGroupID == "" {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("channel must belong to a category to sync permissions"))
	}

	isCompanion, compErr := s.chatStore.IsVoiceTextCompanion(ctx, req.Msg.ChannelId)
	if compErr != nil {
		slog.Error("checking voice text companion for sync", "err", compErr, "channel", req.Msg.ChannelId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if isCompanion {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("sync permissions on the parent voice channel; they are mirrored automatically"))
	}

	callerPos, callerPerms, srv, permErr := s.requirePermission(ctx, userID, ch.ServerID, permissions.ManageRoles)
	if permErr != nil {
		return nil, permErr
	}

	// Verify caller outranks ALL targets of existing channel overrides.
	overrides, err := s.permissionOverrideStore.ListOverridesByTarget(ctx, req.Msg.ChannelId)
	if err != nil {
		slog.Error("listing overrides for sync", "err", err, "channel", req.Msg.ChannelId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// Batch-fetch all roles referenced by role overrides to avoid N+1 queries.
	var roleIDs []string
	for _, o := range overrides {
		if o.RoleID != "" {
			roleIDs = append(roleIDs, o.RoleID)
		}
	}
	roleMap := make(map[string]int) // roleID -> position
	if len(roleIDs) > 0 {
		roles, err := s.roleStore.GetRolesByIDs(ctx, roleIDs, ch.ServerID)
		if err != nil {
			slog.Error("batch fetching roles for sync check", "err", err)
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
		for _, r := range roles {
			roleMap[r.ID] = r.Position
		}
	}

	for _, o := range overrides {
		if o.RoleID != "" {
			pos, ok := roleMap[o.RoleID]
			if ok && callerPos <= pos && userID != srv.OwnerID {
				return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot sync: channel has overrides for a role at or above your position"))
			}
		}
		if o.UserID != "" {
			targetMaxPos, err := s.getUserMaxRolePosition(ctx, o.UserID, ch.ServerID)
			if err != nil {
				if !errors.Is(err, store.ErrNotFound) {
					return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
				}
				// Member left — tolerate.
				continue
			}
			if callerPos <= targetMaxPos && userID != srv.OwnerID {
				return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot sync: channel has overrides for a user at or above your role position"))
			}
		}
	}

	if err := s.refuseOwnLockout(ctx, userID, ch.ServerID, callerPerms, ch, ch.ID, func([]*models.PermissionOverride) []*models.PermissionOverride {
		return nil // the category's apply
	}); err != nil {
		return nil, err
	}

	// Atomically delete all channel-level overrides and mark as synced
	// (a voice channel's text chat follows).
	if err := s.chatStore.SyncChannelToCategory(ctx, req.Msg.ChannelId); err != nil {
		slog.Error("syncing channel to category", "err", err, "channel", req.Msg.ChannelId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// Invalidate permission cache for the channel.
	s.invalidateChannelPermissions(ctx, ch)
	synced := channelAuditEntry(ch, userID, auditOverrideSync)
	synced.Options["category_id"] = ch.ChannelGroupID
	s.audit(ctx, synced)

	// Broadcast CHANNEL_UPDATE event.
	updated, err := s.chatStore.GetChannel(ctx, req.Msg.ChannelId)
	if err != nil {
		slog.Error("fetching channel after sync", "err", err, "channel", req.Msg.ChannelId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	now := time.Now()
	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_CHANNEL_UPDATE,
		Timestamp: timestamppb.New(now),
		Payload: &v1.Event_ChannelUpdate{
			ChannelUpdate: protoconv.Channel(updated),
		},
	}
	if eventData, err := proto.Marshal(event); err == nil {
		privateChID := ""
		if updated.IsPrivate {
			privateChID = updated.ID
		}
		s.nc.Publish(subjects.ServerChannel(updated.ServerID), subjects.EncodeServerChannelEvent(eventData, privateChID))
	}

	// Publish PERMISSIONS_UPDATED signal.
	s.publishPermissionsUpdated(ch.ServerID)

	return connect.NewResponse(&v1.SyncChannelPermissionsResponse{
		Channel: protoconv.Channel(updated),
	}), nil
}

// getUserMaxRolePosition returns the maximum role position for the given user in the given server.
// If the user is not a member (e.g. left), it returns 0, store.ErrNotFound.
func (s *chatService) getUserMaxRolePosition(ctx context.Context, userID, serverID string) (int, error) {
	member, err := s.chatStore.GetMember(ctx, userID, serverID)
	if err != nil {
		return 0, err
	}
	maxPos := 0
	if len(member.RoleIDs) > 0 {
		roles, err := s.roleStore.GetRolesByIDs(ctx, member.RoleIDs, serverID)
		if err != nil {
			return 0, err
		}
		for _, r := range roles {
			if r.Position > maxPos {
				maxPos = r.Position
			}
		}
	}
	return maxPos, nil
}

func (s *chatService) ListPermissionOverrides(ctx context.Context, req *connect.Request[v1.ListPermissionOverridesRequest]) (*connect.Response[v1.ListPermissionOverridesResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.TargetId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("target_id is required"))
	}

	// Listing is for those who may set them, as the settings screen is: Manage
	// Roles and, for a channel, seeing it.
	serverID, isGroup, err := s.resolveTargetServerID(ctx, req.Msg.TargetId)
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("target not found"))
	}
	if _, err := s.openOverrideTarget(ctx, userID, req.Msg.TargetId, serverID, isGroup); err != nil {
		return nil, err
	}
	if _, _, _, err := s.requirePermission(ctx, userID, serverID, permissions.ManageRoles); err != nil {
		return nil, err
	}

	overrides, err := s.permissionOverrideStore.ListOverridesByTarget(ctx, req.Msg.TargetId)
	if err != nil {
		slog.Error("listing permission overrides", "err", err, "target", req.Msg.TargetId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	protoOverrides := make([]*v1.PermissionOverride, len(overrides))
	for i, o := range overrides {
		protoOverrides[i] = permissionOverrideToProto(o)
	}

	return connect.NewResponse(&v1.ListPermissionOverridesResponse{
		PermissionOverrides: protoOverrides,
	}), nil
}

// findOverride is the override a role or user has on a channel or category,
// or nil, for the audit log's before. A failed lookup is nil too: it only
// costs the entry its old values.
func (s *chatService) findOverride(ctx context.Context, targetID, roleID, userID string) *models.PermissionOverride {
	overrides, err := s.permissionOverrideStore.ListOverridesByTarget(ctx, targetID)
	if err != nil {
		slog.Warn("listing overrides for audit log", "err", err, "target", targetID)
		return nil
	}
	for _, o := range overrides {
		if roleID != "" && o.RoleID == roleID || userID != "" && o.UserID == userID {
			return o
		}
	}
	return nil
}

// overrideChanges is how an override's allow and deny bits changed; old or
// new is nil when there was or is none.
func overrideChanges(old, new *models.PermissionOverride) auditChanges {
	var c auditChanges
	bits := func(o *models.PermissionOverride) (allow, deny any) {
		if o == nil {
			return nil, nil
		}
		return permString(o.Allow), permString(o.Deny)
	}
	oldAllow, oldDeny := bits(old)
	newAllow, newDeny := bits(new)
	diffValue(&c, "allow", oldAllow, newAllow)
	diffValue(&c, "deny", oldDeny, newDeny)
	return c
}

// overrideAuditEntry is an entry for an override on a channel (ch set) or a
// category (ch nil), for a role or a user.
func overrideAuditEntry(serverID, actorID, action string, ch *models.Channel, targetID, roleID, userID string, c auditChanges) auditEntry {
	e := auditEntry{
		ServerID: serverID, ActorID: actorID, Action: action,
		TargetType: auditTargetCategory, TargetID: targetID, Changes: c,
		Options: map[string]any{},
	}
	if ch != nil {
		e.TargetType, e.TargetName = auditTargetChannel, ch.Name
		if ch.IsPrivate {
			e.Options[auditPrivateOption] = true
		}
	}
	if roleID != "" {
		e.Options["role_id"] = roleID
	} else {
		e.Options["user_id"] = userID
	}
	return e
}
