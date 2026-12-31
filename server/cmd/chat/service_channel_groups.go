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
	"github.com/mezalabs/meza/internal/subjects"
)

func (s *chatService) CreateChannelGroup(ctx context.Context, req *connect.Request[v1.CreateChannelGroupRequest]) (*connect.Response[v1.CreateChannelGroupResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ServerId == "" || req.Msg.Name == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id and name are required"))
	}
	if len(req.Msg.Name) > 100 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("name must be 100 characters or fewer"))
	}

	if err := s.requireMembership(ctx, userID, req.Msg.ServerId); err != nil {
		return nil, err
	}

	if _, _, _, err := s.requirePermission(ctx, userID, req.Msg.ServerId, permissions.ManageChannels); err != nil {
		return nil, err
	}

	group := &models.ChannelGroup{
		ID:        models.NewID(),
		ServerID:  req.Msg.ServerId,
		Name:      req.Msg.Name,
		CreatedAt: time.Now(),
	}

	created, err := s.channelGroupStore.CreateChannelGroup(ctx, group)
	if err != nil {
		slog.Error("creating channel group", "err", err, "user", userID, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	s.audit(ctx, auditEntry{
		ServerID: req.Msg.ServerId, ActorID: userID, Action: auditCategoryCreate,
		TargetType: auditTargetCategory, TargetID: created.ID, TargetName: created.Name,
	})

	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_CHANNEL_GROUP_CREATE,
		Timestamp: timestamppb.New(time.Now()),
		Payload: &v1.Event_ChannelGroupCreate{
			ChannelGroupCreate: protoconv.ChannelGroup(created),
		},
	}
	eventData, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling event", "err", err)
	} else {
		s.nc.Publish(subjects.ServerChannelGroup(req.Msg.ServerId), eventData)
	}
	// The gateways send the new category to everyone who can see it.
	s.publishAccessChanged(req.Msg.ServerId)

	return connect.NewResponse(&v1.CreateChannelGroupResponse{
		ChannelGroup: protoconv.ChannelGroup(created),
	}), nil
}

func (s *chatService) UpdateChannelGroup(ctx context.Context, req *connect.Request[v1.UpdateChannelGroupRequest]) (*connect.Response[v1.UpdateChannelGroupResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ChannelGroupId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("channel_group_id is required"))
	}
	if req.Msg.Name != nil && len(*req.Msg.Name) > 100 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("name must be 100 characters or fewer"))
	}

	group, err := s.channelGroupStore.GetChannelGroup(ctx, req.Msg.ChannelGroupId)
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("channel group not found"))
	}

	if err := s.requireCategoryAccess(ctx, userID, group.ServerID, group.ID); err != nil {
		return nil, err
	}

	if _, _, _, err := s.requirePermission(ctx, userID, group.ServerID, permissions.ManageChannels); err != nil {
		return nil, err
	}

	var name *string
	var position *int
	if req.Msg.Name != nil {
		name = req.Msg.Name
	}
	if req.Msg.Position != nil {
		p := int(*req.Msg.Position)
		position = &p
	}

	updated, err := s.channelGroupStore.UpdateChannelGroup(ctx, req.Msg.ChannelGroupId, name, position)
	if err != nil {
		slog.Error("updating channel group", "err", err, "user", userID, "group", req.Msg.ChannelGroupId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	// Position is left out: reordering isn't a moderation change.
	var c auditChanges
	diffValue(&c, "name", group.Name, updated.Name)
	s.auditIfChanged(ctx, auditEntry{
		ServerID: group.ServerID, ActorID: userID, Action: auditCategoryUpdate,
		TargetType: auditTargetCategory, TargetID: group.ID, TargetName: updated.Name, Changes: c,
	})

	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_CHANNEL_GROUP_UPDATE,
		Timestamp: timestamppb.New(time.Now()),
		Payload: &v1.Event_ChannelGroupUpdate{
			ChannelGroupUpdate: protoconv.ChannelGroup(updated),
		},
	}
	eventData, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling event", "err", err)
	} else {
		s.nc.Publish(subjects.ServerChannelGroup(group.ServerID), eventData)
	}

	return connect.NewResponse(&v1.UpdateChannelGroupResponse{
		ChannelGroup: protoconv.ChannelGroup(updated),
	}), nil
}

func (s *chatService) DeleteChannelGroup(ctx context.Context, req *connect.Request[v1.DeleteChannelGroupRequest]) (*connect.Response[v1.DeleteChannelGroupResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ChannelGroupId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("channel_group_id is required"))
	}

	group, err := s.channelGroupStore.GetChannelGroup(ctx, req.Msg.ChannelGroupId)
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("channel group not found"))
	}

	if err := s.requireCategoryAccess(ctx, userID, group.ServerID, group.ID); err != nil {
		return nil, err
	}

	if _, _, _, err := s.requirePermission(ctx, userID, group.ServerID, permissions.ManageChannels); err != nil {
		return nil, err
	}
	// Snapshot materializes override rows — require ManageRoles too.
	if _, _, _, err := s.requirePermission(ctx, userID, group.ServerID, permissions.ManageRoles); err != nil {
		return nil, err
	}

	if err := s.chatStore.DeleteChannelGroupWithSnapshot(ctx, req.Msg.ChannelGroupId); err != nil {
		slog.Error("deleting channel group", "err", err, "user", userID, "group", req.Msg.ChannelGroupId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	s.audit(ctx, auditEntry{
		ServerID: group.ServerID, ActorID: userID, Action: auditCategoryDelete,
		TargetType: auditTargetCategory, TargetID: group.ID, TargetName: group.Name,
	})

	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_CHANNEL_GROUP_DELETE,
		Timestamp: timestamppb.New(time.Now()),
		Payload: &v1.Event_ChannelGroupDelete{
			ChannelGroupDelete: &v1.ChannelGroupDeleteEvent{
				ServerId:       group.ServerID,
				ChannelGroupId: req.Msg.ChannelGroupId,
			},
		},
	}
	eventData, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling event", "err", err)
	} else {
		s.nc.Publish(subjects.ServerChannelGroup(group.ServerID), eventData)
	}

	// Snapshot materialized new override rows — invalidate permission cache and notify clients.
	s.permCache.InvalidateServer(ctx, group.ServerID)
	s.publishPermissionsUpdated(group.ServerID)

	return connect.NewResponse(&v1.DeleteChannelGroupResponse{}), nil
}

func (s *chatService) ListChannelGroups(ctx context.Context, req *connect.Request[v1.ListChannelGroupsRequest]) (*connect.Response[v1.ListChannelGroupsResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ServerId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id is required"))
	}

	if err := s.requireMembership(ctx, userID, req.Msg.ServerId); err != nil {
		return nil, err
	}

	groups, err := s.channelGroupStore.ListChannelGroups(ctx, req.Msg.ServerId)
	if err != nil {
		slog.Error("listing channel groups", "err", err, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// Filter out categories the caller cannot view. Resolve ViewChannel at the
	// category level: apply only category-level overrides (no channel
	// overrides) to the member's base role permissions. Gated categories
	// (e.g. the Community template's Moderation category) must not leak to
	// non-members.
	visible, err := s.filterVisibleGroups(ctx, userID, req.Msg.ServerId, groups)
	if err != nil {
		return nil, err
	}

	protoGroups := make([]*v1.ChannelGroup, len(visible))
	for i, g := range visible {
		protoGroups[i] = protoconv.ChannelGroup(g)
	}

	return connect.NewResponse(&v1.ListChannelGroupsResponse{
		ChannelGroups: protoGroups,
	}), nil
}

// requireCategoryAccess fails unless the user is in the server and can see the
// category, as they must to manage it or put a channel in it.
func (s *chatService) requireCategoryAccess(ctx context.Context, userID, serverID, groupID string) error {
	if err := s.requireMembership(ctx, userID, serverID); err != nil {
		return err
	}
	visible, err := s.filterVisibleGroups(ctx, userID, serverID, []*models.ChannelGroup{{ID: groupID, ServerID: serverID}})
	if err != nil {
		return err
	}
	if len(visible) == 0 {
		return connect.NewError(connect.CodePermissionDenied, errors.New("no access to this category"))
	}
	return nil
}

// filterVisibleGroups returns the subset of groups for which the caller has
// ViewChannel at the category level. Owners and Administrator-role members
// see every group via the resolver's existing bypass logic. Empty groups
// (no overrides) inherit the member's default ViewChannel from
// @everyone/role permissions and are returned as-is.
func (s *chatService) filterVisibleGroups(ctx context.Context, userID, serverID string, groups []*models.ChannelGroup) ([]*models.ChannelGroup, error) {
	if len(groups) == 0 {
		return groups, nil
	}

	base, err := s.channelAccess.PermissionInput(ctx, userID, serverID, "")
	if err != nil {
		slog.Error("getting permissions for category filter", "err", err, "user", userID, "server", serverID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if base.IsOwner {
		return groups, nil
	}

	groupIDs := make([]string, len(groups))
	for i, g := range groups {
		groupIDs[i] = g.ID
	}
	overridesByGroup, err := s.permissionOverrideStore.GetOverridesForChannelGroups(ctx, groupIDs, append([]string{serverID}, base.RoleIDs...), userID)
	if err != nil {
		slog.Error("getting group overrides for category filter", "err", err, "server", serverID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	nowUnix := time.Now().Unix()
	visible := make([]*models.ChannelGroup, 0, len(groups))
	for _, g := range groups {
		input := base.ResolveInput
		if overrides, ok := overridesByGroup[g.ID]; ok {
			input.GroupRoleOverrides = overrides.GroupRoleOverrides
			input.GroupUserOverride = overrides.GroupUserOverride
		}
		perms := permissions.ResolveEffective(input, nowUnix)
		if permissions.Has(perms, permissions.ViewChannel) {
			visible = append(visible, g)
		}
	}
	return visible, nil
}
