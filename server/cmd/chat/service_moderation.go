package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	bfnats "github.com/mezalabs/meza/internal/nats"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/profilevis"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
)

// --- Member moderation handlers ---

func (s *chatService) ListMembers(ctx context.Context, req *connect.Request[v1.ListMembersRequest]) (*connect.Response[v1.ListMembersResponse], error) {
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

	members, err := s.chatStore.ListMembers(ctx, req.Msg.ServerId, req.Msg.After, int(req.Msg.Limit))
	if err != nil {
		slog.Error("listing members", "err", err, "user", userID, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	protoMembers, protoUsers := s.memberPage(ctx, userID, req.Msg.ServerId, members)
	return connect.NewResponse(&v1.ListMembersResponse{
		Members: protoMembers,
		Users:   protoUsers,
	}), nil
}

// SearchMembers allows memberSearchLimit searches per memberSearchWindowSec
// per user: a few a second, as the owner types with a debounce.
const (
	memberSearchWindowSec = 10
	memberSearchLimit     = 30
)

func (s *chatService) SearchMembers(ctx context.Context, req *connect.Request[v1.SearchMembersRequest]) (*connect.Response[v1.SearchMembersResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ServerId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id is required"))
	}
	query := strings.TrimPrefix(strings.TrimSpace(req.Msg.Query), "@")
	if utf8.RuneCountInString(query) > 100 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("query is too long"))
	}
	// Only the owner has a use for it, choosing who to hand the server to,
	// and each search can scan every member of a large server.
	srv, err := s.chatStore.GetServer(ctx, req.Msg.ServerId)
	if err != nil || srv.OwnerID != userID {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("only the server owner can search its members"))
	}
	if err := s.checkRateLimit(ctx, "member_search_rl", userID, memberSearchWindowSec, memberSearchLimit); err != nil {
		return nil, err
	}

	members, err := s.chatStore.SearchMembers(ctx, req.Msg.ServerId, query, int(req.Msg.Limit), req.Msg.LocalOnly)
	if err != nil {
		slog.Error("searching members", "err", err, "user", userID, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	protoMembers, protoUsers := s.memberPage(ctx, userID, req.Msg.ServerId, members)
	return connect.NewResponse(&v1.SearchMembersResponse{
		Members: protoMembers,
		Users:   protoUsers,
	}), nil
}

// memberPage is a page of members as the caller may see them, with their
// public profiles as a sidecar.
func (s *chatService) memberPage(ctx context.Context, userID, serverID string, members []*models.Member) ([]*v1.Member, []*v1.PublicUser) {
	// Ask whether the caller sees timeouts only when someone else on the page has one.
	seesTimeouts := slices.ContainsFunc(members, func(m *models.Member) bool {
		return m.TimedOutUntil != nil && m.UserID != userID
	}) && s.hasPermission(ctx, userID, serverID, permissions.TimeoutMembers)
	protoMembers := make([]*v1.Member, len(members))
	userIDs := make([]string, len(members))
	for i, m := range members {
		protoMembers[i] = memberToProtoFor(m, userID, seesTimeouts)
		userIDs[i] = m.UserID
	}

	// Enrich with public profile data (best-effort — don't fail the request).
	var protoUsers []*v1.PublicUser
	if len(userIDs) > 0 && s.authStore != nil {
		users, err := s.authStore.GetUsersByIDs(ctx, userIDs)
		if err != nil {
			slog.Warn("fetching user profiles for member list", "err", err, "server", serverID)
		} else {
			vis := s.memberVisibility(ctx, userID)
			protoUsers = make([]*v1.PublicUser, len(users))
			for i, u := range users {
				pu := &v1.PublicUser{
					Id:          u.ID,
					Username:    u.Username,
					DisplayName: u.DisplayName,
					AvatarUrl:   u.AvatarURL,
				}
				// Hidden when the rule says so, and when it can't be checked.
				full, err := profilevis.CanSeeFull(ctx, vis, userID, u)
				if err != nil {
					slog.Error("checking profile visibility", "err", err, "target_user", u.ID)
				}
				if full {
					pu.Bio = u.Bio
					pu.Pronouns = u.Pronouns
					pu.BannerUrl = u.BannerURL
					pu.ThemeColorPrimary = u.ThemeColorPrimary
					pu.ThemeColorSecondary = u.ThemeColorSecondary
				} else {
					pu.ProfileLimited = true
				}
				protoUsers[i] = pu
			}
		}
	}

	return protoMembers, protoUsers
}

// memberVisibility answers profilevis's questions for one member-list page.
// Everyone listed shares the server with the caller, and their blocks are
// read once for the page rather than once per member.
func (s *chatService) memberVisibility(ctx context.Context, callerID string) profilevis.Lookups {
	ids, err := s.blockStore.ListBlockedEither(ctx, callerID)
	v := pageVisibility{friends: s.friendStore, blocked: make(map[string]bool, len(ids))}
	if err != nil {
		// Unknown blocks hide every profile on the page, logged once.
		slog.Error("listing blocks for member profiles", "err", err, "user", callerID)
		v.blockedAll = true
	}
	for _, id := range ids {
		v.blocked[id] = true
	}
	return v
}

type pageVisibility struct {
	friends    store.FriendStorer
	blocked    map[string]bool
	blockedAll bool
}

func (v pageVisibility) IsBlockedEither(_ context.Context, _, target string) (bool, error) {
	return v.blockedAll || v.blocked[target], nil
}

func (v pageVisibility) AreFriends(ctx context.Context, a, b string) (bool, error) {
	return v.friends.AreFriends(ctx, a, b)
}

func (pageVisibility) ShareAnyServer(context.Context, string, string) (bool, error) {
	return true, nil
}

func (s *chatService) UpdateMember(ctx context.Context, req *connect.Request[v1.UpdateMemberRequest]) (*connect.Response[v1.UpdateMemberResponse], error) {
	// 1. Authenticate.
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}

	// 2. Validate.
	if req.Msg.ServerId == "" || req.Msg.UserId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id and user_id are required"))
	}

	if req.Msg.Nickname == nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("no changes requested"))
	}

	// Validate nickname length and content.
	if *req.Msg.Nickname != "" {
		nick := *req.Msg.Nickname
		if len(nick) > 32 {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("nickname must be 32 characters or fewer"))
		}
		for _, r := range nick {
			if r < 0x20 || r == 0x7F {
				return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("nickname must not contain control characters"))
			}
		}
	}

	// 3. Membership — caller must be a member.
	if err := s.requireMembership(ctx, userID, req.Msg.ServerId); err != nil {
		return nil, err
	}

	// 4. Target must be a member.
	targetIsMember, err := s.chatStore.IsMember(ctx, req.Msg.UserId, req.Msg.ServerId)
	if err != nil {
		slog.Error("checking target membership", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if !targetIsMember {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("user is not a member of this server"))
	}

	srv, err := s.chatStore.GetServer(ctx, req.Msg.ServerId)
	if err != nil {
		slog.Error("getting server", "err", err, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// --- Nickname handling ---
	var oldNickname *string // set when changing someone else's: audited
	if req.Msg.UserId == userID {
		// Self-nickname change: require ChangeNickname.
		perms, permErr := s.resolvePermissions(ctx, userID, req.Msg.ServerId, "")
		if permErr != nil {
			return nil, permErr
		}
		if !permissions.Has(perms, permissions.ChangeNickname) {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("missing ChangeNickname permission"))
		}
	} else {
		// Changing another's nickname: require ManageNicknames + hierarchy.
		perms, permErr := s.resolvePermissions(ctx, userID, req.Msg.ServerId, "")
		if permErr != nil {
			return nil, permErr
		}
		if !permissions.Has(perms, permissions.ManageNicknames) {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("missing ManageNicknames permission"))
		}
		// Owner protection.
		if srv.OwnerID == req.Msg.UserId && userID != srv.OwnerID {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot modify the server owner's nickname"))
		}
		// Hierarchy check (skip for owner — owner outranks everyone).
		if userID != srv.OwnerID {
			callerPos, cpErr := s.getEffectivePosition(ctx, userID, req.Msg.ServerId)
			if cpErr != nil {
				return nil, cpErr
			}
			targetPos, tpErr := s.getEffectivePosition(ctx, req.Msg.UserId, req.Msg.ServerId)
			if tpErr != nil {
				return nil, tpErr
			}
			if callerPos <= targetPos {
				return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot modify nickname of a member with equal or higher role"))
			}
		}
		before, err := s.chatStore.GetMember(ctx, req.Msg.UserId, req.Msg.ServerId)
		if err != nil {
			slog.Error("getting member before nickname change", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
		oldNickname = &before.Nickname
	}
	if err := s.chatStore.SetMemberNickname(ctx, req.Msg.ServerId, req.Msg.UserId, *req.Msg.Nickname); err != nil {
		slog.Error("setting member nickname", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if oldNickname != nil {
		var c auditChanges
		diffField(&c, "nickname", *oldNickname, req.Msg.Nickname)
		s.auditIfChanged(ctx, auditEntry{
			ServerID: req.Msg.ServerId, ActorID: userID, Action: auditMemberUpdate,
			TargetType: auditTargetUser, TargetID: req.Msg.UserId, Changes: c,
		})
	}

	// Response — fetch updated member.
	member, err := s.chatStore.GetMember(ctx, req.Msg.UserId, req.Msg.ServerId)
	if err != nil {
		slog.Error("getting member after update", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	memberProto := memberToProto(member)

	// Event — publish MEMBER_UPDATE via NATS.
	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_MEMBER_UPDATE,
		Timestamp: timestamppb.New(time.Now()),
		Payload: &v1.Event_MemberUpdate{
			MemberUpdate: memberProto,
		},
	}
	eventData, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling event", "err", err)
	} else {
		s.nc.Publish(subjects.ServerMember(req.Msg.ServerId), eventData)
	}

	return connect.NewResponse(&v1.UpdateMemberResponse{
		Member: memberToProtoFor(member, userID, false),
	}), nil
}

func (s *chatService) SetMemberRoles(ctx context.Context, req *connect.Request[v1.SetMemberRolesRequest]) (*connect.Response[v1.SetMemberRolesResponse], error) {
	// 1. Authenticate.
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}

	// 2. Validate.
	if req.Msg.ServerId == "" || req.Msg.UserId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id and user_id are required"))
	}
	if len(req.Msg.RoleIds) > 250 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("too many role_ids (max 250)"))
	}

	// 3. Membership — caller must be a member.
	if err := s.requireMembership(ctx, userID, req.Msg.ServerId); err != nil {
		return nil, err
	}

	// 4. Target must be a member.
	targetIsMember, err := s.chatStore.IsMember(ctx, req.Msg.UserId, req.Msg.ServerId)
	if err != nil {
		slog.Error("checking target membership", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if !targetIsMember {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("user is not a member of this server"))
	}

	// Permission — require ManageRoles. An early refusal; authorizeRoleChange
	// checks it again under lock.
	_, _, srv, permErr := s.requirePermission(ctx, userID, req.Msg.ServerId, permissions.ManageRoles)
	if permErr != nil {
		return nil, permErr
	}

	// Owner protection: non-owners cannot modify the owner's roles.
	if srv.OwnerID == req.Msg.UserId && userID != srv.OwnerID {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot modify the server owner's roles"))
	}

	// Self-assignment block: non-owners cannot assign roles to themselves.
	if req.Msg.UserId == userID && userID != srv.OwnerID {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot modify your own roles"))
	}

	// Deduplicate role IDs and strip the implicit @everyone role (id = serverID).
	seen := make(map[string]struct{}, len(req.Msg.RoleIds))
	dedupedRoleIDs := make([]string, 0, len(req.Msg.RoleIds))
	for _, id := range req.Msg.RoleIds {
		if id == req.Msg.ServerId {
			continue // @everyone is implicit, never stored in member_roles
		}
		if _, exists := seen[id]; !exists {
			seen[id] = struct{}{}
			dedupedRoleIDs = append(dedupedRoleIDs, id)
		}
	}

	// Hierarchy and escalation are checked inside the store's transaction, on
	// the roles as they are with the server's roles and both members locked,
	// so a role edit, reorder or assignment can't land between check and write.
	// The owner bypasses them.
	// It also keeps the roles as read under lock, for the audit log.
	var held, requested []*models.Role
	authorize := func(c store.RoleChange) error {
		held, requested = c.Held, c.Requested
		if userID == srv.OwnerID {
			return nil
		}
		return authorizeRoleChange(c)
	}
	if err := s.roleStore.SetMemberRoles(ctx, userID, req.Msg.UserId, req.Msg.ServerId, dedupedRoleIDs, authorize); err != nil {
		var cerr *connect.Error
		switch {
		case errors.As(err, &cerr):
			return nil, cerr
		case errors.Is(err, store.ErrUnknownRole):
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("one or more role_ids are invalid"))
		case errors.Is(err, store.ErrNotFound):
			return nil, connect.NewError(connect.CodeNotFound, errors.New("user is not a member of this server"))
		case errors.Is(err, store.ErrRolesChanged):
			return nil, connect.NewError(connect.CodeAborted, errors.New("roles changed while saving; try again"))
		}
		slog.Error("setting member roles", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// Invalidate permission cache for the affected user.
	s.permCache.InvalidateUser(ctx, req.Msg.UserId, req.Msg.ServerId)

	// Publish PERMISSIONS_UPDATED signal (role assignment affects permissions).
	s.publishPermissionsUpdated(req.Msg.ServerId)

	// Response — fetch updated member.
	member, err := s.chatStore.GetMember(ctx, req.Msg.UserId, req.Msg.ServerId)
	if err != nil {
		slog.Error("getting member after role update", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if added, removed := roleDiff(held, requested); len(added)+len(removed) > 0 {
		s.audit(ctx, auditEntry{
			ServerID: req.Msg.ServerId, ActorID: userID, Action: auditMemberRolesUpdate,
			TargetType: auditTargetUser, TargetID: req.Msg.UserId,
			Options: map[string]any{"added": added, "removed": removed},
		})
	}
	memberProto := memberToProto(member)

	// Event — publish MEMBER_UPDATE via NATS.
	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_MEMBER_UPDATE,
		Timestamp: timestamppb.New(time.Now()),
		Payload: &v1.Event_MemberUpdate{
			MemberUpdate: memberProto,
		},
	}
	eventData, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling event", "err", err)
	} else {
		s.nc.Publish(subjects.ServerMember(req.Msg.ServerId), eventData)
	}

	return connect.NewResponse(&v1.SetMemberRolesResponse{
		Member: memberToProtoFor(member, userID, false),
	}), nil
}

// authorizeRoleChange is SetMemberRoles' rule for everyone but the owner. The
// caller needs Manage Roles, must not be timed out, and may only touch a member whose every role,
// held now or requested, they could assign: below their highest role and
// granting nothing they lack. Checking the held roles too means a caller can't
// strip a role they couldn't have given by sending a set without it.
// client/packages/core/src/store/memberPermissions.ts mirrors this rule.
func authorizeRoleChange(c store.RoleChange) error {
	var callerPerms int64
	var callerPos int
	for _, r := range c.Caller {
		callerPerms |= r.Permissions
		if r.Position > callerPos {
			callerPos = r.Position
		}
	}
	if !permissions.Has(callerPerms, permissions.ManageRoles) {
		return connect.NewError(connect.CodePermissionDenied, errors.New("missing permission"))
	}
	if permissions.Has(callerPerms, permissions.Administrator) {
		callerPerms = permissions.AllPermissions
	} else if c.CallerTimedOut {
		return errTimedOut()
	}
	for _, r := range c.Held {
		if r.Position >= callerPos || r.Permissions&^callerPerms != 0 {
			return connect.NewError(connect.CodePermissionDenied, errors.New("member holds a role you cannot assign"))
		}
	}
	for _, r := range c.Requested {
		if r.Position >= callerPos {
			return connect.NewError(connect.CodePermissionDenied, errors.New("cannot assign a role with equal or higher position"))
		}
	}
	for _, r := range c.Requested {
		if r.Permissions&^callerPerms != 0 {
			return connect.NewError(connect.CodePermissionDenied, errors.New("cannot assign roles with permissions you do not have"))
		}
	}
	return nil
}

func (s *chatService) KickMember(ctx context.Context, req *connect.Request[v1.KickMemberRequest]) (*connect.Response[v1.KickMemberResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ServerId == "" || req.Msg.UserId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id and user_id are required"))
	}

	if err := s.requireMembership(ctx, userID, req.Msg.ServerId); err != nil {
		return nil, err
	}

	callerPos, _, srv, err := s.requirePermission(ctx, userID, req.Msg.ServerId, permissions.KickMembers)
	if err != nil {
		return nil, err
	}

	// Cannot kick yourself.
	if req.Msg.UserId == userID {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("cannot kick yourself"))
	}

	// Cannot kick the server owner.
	if srv.OwnerID == req.Msg.UserId {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot kick the server owner"))
	}

	// Verify target is actually a member.
	targetIsMember, err := s.chatStore.IsMember(ctx, req.Msg.UserId, req.Msg.ServerId)
	if err != nil {
		slog.Error("checking target membership", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if !targetIsMember {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("user is not a member of this server"))
	}

	// Hierarchy check: caller must outrank target.
	targetPos, err := s.getEffectivePosition(ctx, req.Msg.UserId, req.Msg.ServerId)
	if err != nil {
		return nil, err
	}
	if callerPos <= targetPos {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot kick a member with equal or higher role"))
	}

	if err := s.chatStore.RemoveMember(ctx, req.Msg.UserId, req.Msg.ServerId); err != nil {
		if errors.Is(err, store.ErrMemberIsOwner) { // handed to them meanwhile
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot kick the server owner"))
		}
		slog.Error("removing member", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	bfnats.PublishMemberRemoved(s.nc, req.Msg.ServerId, req.Msg.UserId)
	s.audit(ctx, auditEntry{
		ServerID: req.Msg.ServerId, ActorID: userID, Action: auditMemberKick,
		TargetType: auditTargetUser, TargetID: req.Msg.UserId,
	})

	// Emit system message (config-aware: channel routing, enable/disable, templates).
	s.publishServerSystemMessage(ctx, req.Msg.ServerId,
		uint32(v1.MessageType_MESSAGE_TYPE_MEMBER_KICK), "kick",
		MemberKickContent{UserID: req.Msg.UserId, ActorID: userID, Action: "kick"},
		map[string]string{
			"user":  s.resolveDisplayName(ctx, req.Msg.UserId, req.Msg.ServerId),
			"actor": s.resolveDisplayName(ctx, userID, req.Msg.ServerId),
		},
	)

	return connect.NewResponse(&v1.KickMemberResponse{}), nil
}

// --- Ban handlers ---

func (s *chatService) BanMember(ctx context.Context, req *connect.Request[v1.BanMemberRequest]) (*connect.Response[v1.BanMemberResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ServerId == "" || req.Msg.UserId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id and user_id are required"))
	}

	if err := s.requireMembership(ctx, userID, req.Msg.ServerId); err != nil {
		return nil, err
	}

	callerPos, _, srv, err := s.requirePermission(ctx, userID, req.Msg.ServerId, permissions.BanMembers)
	if err != nil {
		return nil, err
	}

	// Cannot ban yourself.
	if req.Msg.UserId == userID {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("cannot ban yourself"))
	}

	// Cannot ban the server owner.
	if srv.OwnerID == req.Msg.UserId {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot ban the server owner"))
	}

	// Check if already banned.
	alreadyBanned, err := s.banStore.IsBanned(ctx, req.Msg.ServerId, req.Msg.UserId)
	if err != nil {
		slog.Error("checking ban", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if alreadyBanned {
		return nil, connect.NewError(connect.CodeAlreadyExists, errors.New("user is already banned"))
	}

	// Bans keep at most 512 characters of reason (bans_reason_check); none is NULL.
	reason := truncateRunes(req.Msg.GetReason(), 512)
	ban := &models.Ban{
		ServerID:  req.Msg.ServerId,
		UserID:    req.Msg.UserId,
		Reason:    reason,
		BannedBy:  &userID,
		CreatedAt: time.Now(),
	}

	// Check if target is a member of the server.
	isMember, err := s.chatStore.IsMember(ctx, req.Msg.UserId, req.Msg.ServerId)
	if err != nil {
		slog.Error("checking membership", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	if isMember {
		// Target is a member — enforce hierarchy and atomically ban + remove.
		targetPos, err := s.getEffectivePosition(ctx, req.Msg.UserId, req.Msg.ServerId)
		if err != nil {
			return nil, err
		}
		if callerPos <= targetPos {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot ban a member with equal or higher role"))
		}

		if err := s.banStore.CreateBanAndRemoveMember(ctx, ban, callerPos); err != nil {
			if errors.Is(err, store.ErrMemberIsOwner) { // handed to them meanwhile
				return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot ban the server owner"))
			}
			slog.Error("banning member", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}

		bfnats.PublishMemberRemoved(s.nc, req.Msg.ServerId, req.Msg.UserId)
	} else {
		// Pre-emptive ban — no hierarchy check needed.
		created, err := s.banStore.CreateBan(ctx, ban)
		if err != nil {
			slog.Error("creating ban", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
			return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
		}
		if !created {
			return nil, connect.NewError(connect.CodeAlreadyExists, errors.New("user is already banned"))
		}
	}
	banOpts := map[string]any{}
	if reason != "" {
		banOpts["reason"] = reason
	}
	s.audit(ctx, auditEntry{
		ServerID: req.Msg.ServerId, ActorID: userID, Action: auditMemberBan,
		TargetType: auditTargetUser, TargetID: req.Msg.UserId, Options: banOpts,
	})

	// Emit system message (config-aware: channel routing, enable/disable, templates).
	s.publishServerSystemMessage(ctx, req.Msg.ServerId,
		uint32(v1.MessageType_MESSAGE_TYPE_MEMBER_KICK), "ban",
		MemberKickContent{UserID: req.Msg.UserId, ActorID: userID, Action: "ban", Reason: reason},
		map[string]string{
			"user":   s.resolveDisplayName(ctx, req.Msg.UserId, req.Msg.ServerId),
			"actor":  s.resolveDisplayName(ctx, userID, req.Msg.ServerId),
			"reason": reason,
		},
	)

	return connect.NewResponse(&v1.BanMemberResponse{}), nil
}

func (s *chatService) UnbanMember(ctx context.Context, req *connect.Request[v1.UnbanMemberRequest]) (*connect.Response[v1.UnbanMemberResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ServerId == "" || req.Msg.UserId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id and user_id are required"))
	}

	if err := s.requireMembership(ctx, userID, req.Msg.ServerId); err != nil {
		return nil, err
	}

	if _, _, _, err := s.requirePermission(ctx, userID, req.Msg.ServerId, permissions.BanMembers); err != nil {
		return nil, err
	}

	// Verify the user is actually banned.
	isBanned, err := s.banStore.IsBanned(ctx, req.Msg.ServerId, req.Msg.UserId)
	if err != nil {
		slog.Error("checking ban", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if !isBanned {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("user is not banned"))
	}

	if err := s.banStore.DeleteBan(ctx, req.Msg.ServerId, req.Msg.UserId); err != nil {
		slog.Error("deleting ban", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	s.audit(ctx, auditEntry{
		ServerID: req.Msg.ServerId, ActorID: userID, Action: auditMemberUnban,
		TargetType: auditTargetUser, TargetID: req.Msg.UserId,
	})

	return connect.NewResponse(&v1.UnbanMemberResponse{}), nil
}

func (s *chatService) ListBans(ctx context.Context, req *connect.Request[v1.ListBansRequest]) (*connect.Response[v1.ListBansResponse], error) {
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

	if _, _, _, err := s.requirePermission(ctx, userID, req.Msg.ServerId, permissions.BanMembers); err != nil {
		return nil, err
	}

	bans, err := s.banStore.ListBans(ctx, req.Msg.ServerId)
	if err != nil {
		slog.Error("listing bans", "err", err, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	protoBans := make([]*v1.Ban, len(bans))
	for i, b := range bans {
		protoBans[i] = banToProto(b)
	}

	return connect.NewResponse(&v1.ListBansResponse{
		Bans: protoBans,
	}), nil
}

// --- Role handlers ---

// exceedsCallerPermissions reports whether perms holds any bit the caller
// doesn't effectively have. Administrator counts as every permission.
func exceedsCallerPermissions(callerPerms, perms int64) bool {
	if permissions.Has(callerPerms, permissions.Administrator) {
		callerPerms = permissions.AllPermissions
	}
	return perms&^callerPerms != 0
}

func (s *chatService) CreateRole(ctx context.Context, req *connect.Request[v1.CreateRoleRequest]) (*connect.Response[v1.CreateRoleResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ServerId == "" || req.Msg.Name == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id and name are required"))
	}

	if err := s.requireMembership(ctx, userID, req.Msg.ServerId); err != nil {
		return nil, err
	}

	_, callerPerms, srv, err := s.requirePermission(ctx, userID, req.Msg.ServerId, permissions.ManageRoles)
	if err != nil {
		return nil, err
	}

	// Validate permissions if provided.
	if req.Msg.Permissions != 0 && !permissions.Validate(req.Msg.Permissions) {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("invalid permissions"))
	}

	// Non-owner escalation check: cannot create a role with permissions the caller does not have.
	// This also covers is_self_assignable: a new role's permissions are exactly
	// req.Msg.Permissions, so a self-assignable role can't exceed the caller's.
	if userID != srv.OwnerID && exceedsCallerPermissions(callerPerms, req.Msg.Permissions) {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot set permissions you do not have"))
	}

	role := &models.Role{
		ID:               models.NewID(),
		ServerID:         req.Msg.ServerId,
		Name:             req.Msg.Name,
		Permissions:      req.Msg.Permissions,
		Color:            int(req.Msg.Color),
		IsSelfAssignable: req.Msg.IsSelfAssignable,
		CreatedAt:        time.Now(),
	}

	created, err := s.roleStore.CreateRole(ctx, role)
	if err != nil {
		slog.Error("creating role", "err", err, "user", userID, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	var roleChanges auditChanges // the name is the entry's TargetName
	if created.Permissions != 0 {
		roleChanges.add("permissions", nil, permString(created.Permissions))
	}
	if created.Color != 0 {
		roleChanges.add("color", nil, created.Color)
	}
	if created.IsSelfAssignable {
		roleChanges.add("is_self_assignable", nil, true)
	}
	s.audit(ctx, auditEntry{
		ServerID: req.Msg.ServerId, ActorID: userID, Action: auditRoleCreate,
		TargetType: auditTargetRole, TargetID: created.ID, TargetName: created.Name,
		Changes: roleChanges,
	})

	// Broadcast role create event.
	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_ROLE_CREATE,
		Timestamp: timestamppb.New(time.Now()),
		Payload: &v1.Event_RoleCreate{
			RoleCreate: roleToProto(created),
		},
	}
	eventData, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling event", "err", err)
	} else {
		s.nc.Publish(subjects.ServerRole(req.Msg.ServerId), eventData)
	}

	return connect.NewResponse(&v1.CreateRoleResponse{
		Role: roleToProto(created),
	}), nil
}

func (s *chatService) UpdateRole(ctx context.Context, req *connect.Request[v1.UpdateRoleRequest]) (*connect.Response[v1.UpdateRoleResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.RoleId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("role_id is required"))
	}

	// Look up role to get server_id (IDOR prevention).
	role, err := s.roleStore.GetRole(ctx, req.Msg.RoleId)
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("role not found"))
	}

	if err := s.requireMembership(ctx, userID, role.ServerID); err != nil {
		return nil, err
	}

	callerPos, callerPerms, srv, err := s.requirePermission(ctx, userID, role.ServerID, permissions.ManageRoles)
	if err != nil {
		return nil, err
	}

	// @everyone role protection: cannot change name or become self-assignable
	// (onboarding would then store an @everyone row in member_roles).
	if role.ID == role.ServerID {
		if req.Msg.Name != nil {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("cannot rename the @everyone role"))
		}
		if req.Msg.IsSelfAssignable != nil && *req.Msg.IsSelfAssignable {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("the @everyone role cannot be self-assignable"))
		}
	}

	// Hierarchy check: caller must outrank the role being edited.
	// @everyone is position 0, so any role holder outranks it — this is correct.
	if callerPos <= role.Position {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot modify a role with equal or higher position"))
	}

	// Validate permissions if provided.
	if req.Msg.Permissions != nil && !permissions.Validate(*req.Msg.Permissions) {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("invalid permissions"))
	}

	// Non-owner escalation checks.
	if userID != srv.OwnerID {
		// Cannot set permissions the caller does not have.
		if req.Msg.Permissions != nil && exceedsCallerPermissions(callerPerms, *req.Msg.Permissions) {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot set permissions you do not have"))
		}
		// Any member can grant themselves a self-assignable role through
		// onboarding. So when this request makes a role self-assignable, or
		// changes the permissions of one that stays self-assignable, the role's
		// resulting permissions must not exceed the caller's.
		makesSelfAssignable := req.Msg.IsSelfAssignable != nil && *req.Msg.IsSelfAssignable
		staysSelfAssignable := role.IsSelfAssignable && req.Msg.IsSelfAssignable == nil
		resultingPerms := role.Permissions
		if req.Msg.Permissions != nil {
			resultingPerms = *req.Msg.Permissions
		}
		if (makesSelfAssignable || (staysSelfAssignable && req.Msg.Permissions != nil)) &&
			exceedsCallerPermissions(callerPerms, resultingPerms) {
			return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot make a role self-assignable that has permissions you do not have"))
		}
	}

	var name *string
	var perms *int64
	var color *int
	var isSelfAssignable *bool
	if req.Msg.Name != nil {
		name = req.Msg.Name
	}
	if req.Msg.Permissions != nil {
		perms = req.Msg.Permissions
	}
	if req.Msg.Color != nil {
		c := int(*req.Msg.Color)
		color = &c
	}
	if req.Msg.IsSelfAssignable != nil {
		isSelfAssignable = req.Msg.IsSelfAssignable
	}

	before := *role // as it was, for the audit log
	updated, err := s.roleStore.UpdateRole(ctx, req.Msg.RoleId, name, perms, color, isSelfAssignable)
	if err != nil {
		slog.Error("updating role", "err", err, "user", userID, "role", req.Msg.RoleId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	var roleChanges auditChanges
	diffField(&roleChanges, "name", before.Name, name)
	diffPermissions(&roleChanges, "permissions", before.Permissions, perms)
	diffField(&roleChanges, "color", before.Color, color)
	diffField(&roleChanges, "is_self_assignable", before.IsSelfAssignable, isSelfAssignable)
	s.auditIfChanged(ctx, auditEntry{
		ServerID: role.ServerID, ActorID: userID, Action: auditRoleUpdate,
		TargetType: auditTargetRole, TargetID: role.ID, TargetName: updated.Name,
		Changes: roleChanges,
	})

	// Invalidate permission cache for entire server (role change affects all members with this role).
	s.permCache.InvalidateServer(ctx, role.ServerID)

	// Broadcast role update event.
	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_ROLE_UPDATE,
		Timestamp: timestamppb.New(time.Now()),
		Payload: &v1.Event_RoleUpdate{
			RoleUpdate: roleToProto(updated),
		},
	}
	eventData, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling event", "err", err)
	} else {
		s.nc.Publish(subjects.ServerRole(role.ServerID), eventData)
	}

	// Publish PERMISSIONS_UPDATED signal (role change affects permissions).
	s.publishPermissionsUpdated(role.ServerID)

	return connect.NewResponse(&v1.UpdateRoleResponse{
		Role: roleToProto(updated),
	}), nil
}

func (s *chatService) DeleteRole(ctx context.Context, req *connect.Request[v1.DeleteRoleRequest]) (*connect.Response[v1.DeleteRoleResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.RoleId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("role_id is required"))
	}

	// Look up role to get server_id (IDOR prevention).
	role, err := s.roleStore.GetRole(ctx, req.Msg.RoleId)
	if err != nil {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("role not found"))
	}

	if err := s.requireMembership(ctx, userID, role.ServerID); err != nil {
		return nil, err
	}

	callerPos, _, _, err := s.requirePermission(ctx, userID, role.ServerID, permissions.ManageRoles)
	if err != nil {
		return nil, err
	}

	// Cannot delete the @everyone role.
	if role.ID == role.ServerID {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("cannot delete the @everyone role"))
	}

	// Hierarchy check: caller must outrank the role being deleted.
	if callerPos <= role.Position {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot delete a role with equal or higher position"))
	}

	if err := s.roleStore.DeleteRole(ctx, req.Msg.RoleId); err != nil {
		slog.Error("deleting role", "err", err, "user", userID, "role", req.Msg.RoleId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	s.audit(ctx, auditEntry{
		ServerID: role.ServerID, ActorID: userID, Action: auditRoleDelete,
		TargetType: auditTargetRole, TargetID: role.ID, TargetName: role.Name,
	})

	// Invalidate permission cache for entire server (role deletion affects all members with this role).
	s.permCache.InvalidateServer(ctx, role.ServerID)

	// Broadcast role delete event.
	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_ROLE_DELETE,
		Timestamp: timestamppb.New(time.Now()),
		Payload: &v1.Event_RoleDelete{
			RoleDelete: &v1.RoleDeleteEvent{
				ServerId: role.ServerID,
				RoleId:   req.Msg.RoleId,
			},
		},
	}
	eventData, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling event", "err", err)
	} else {
		s.nc.Publish(subjects.ServerRole(role.ServerID), eventData)
	}

	// Publish PERMISSIONS_UPDATED signal (role deletion affects permissions).
	s.publishPermissionsUpdated(role.ServerID)

	return connect.NewResponse(&v1.DeleteRoleResponse{}), nil
}

func (s *chatService) ListRoles(ctx context.Context, req *connect.Request[v1.ListRolesRequest]) (*connect.Response[v1.ListRolesResponse], error) {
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

	roles, err := s.roleStore.ListRoles(ctx, req.Msg.ServerId)
	if err != nil {
		slog.Error("listing roles", "err", err, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	protoRoles := make([]*v1.Role, len(roles))
	for i, r := range roles {
		protoRoles[i] = roleToProto(r)
	}

	return connect.NewResponse(&v1.ListRolesResponse{
		Roles: protoRoles,
	}), nil
}

func (s *chatService) ReorderRoles(ctx context.Context, req *connect.Request[v1.ReorderRolesRequest]) (*connect.Response[v1.ReorderRolesResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ServerId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id is required"))
	}
	if len(req.Msg.RoleIds) == 0 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("role_ids is required"))
	}
	if len(req.Msg.RoleIds) > 250 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("too many role_ids (max 250)"))
	}

	if err := s.requireMembership(ctx, userID, req.Msg.ServerId); err != nil {
		return nil, err
	}

	callerPos, _, srv, err := s.requirePermission(ctx, userID, req.Msg.ServerId, permissions.ManageRoles)
	if err != nil {
		return nil, err
	}

	// Owner uses math.MaxInt32 as effective position (outranks everything).
	if userID == srv.OwnerID {
		callerPos = int(^uint(0) >> 1) // math.MaxInt
	}

	// Deduplicate role IDs.
	seen := make(map[string]struct{}, len(req.Msg.RoleIds))
	dedupedRoleIDs := make([]string, 0, len(req.Msg.RoleIds))
	for _, id := range req.Msg.RoleIds {
		if id == req.Msg.ServerId {
			return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("@everyone role cannot be reordered"))
		}
		if _, exists := seen[id]; !exists {
			seen[id] = struct{}{}
			dedupedRoleIDs = append(dedupedRoleIDs, id)
		}
	}

	// Store handles: locking, TOCTOU-safe hierarchy re-check, completeness verification,
	// position assignment, and above-caller role shifting.
	roles, err := s.roleStore.ReorderRoles(ctx, req.Msg.ServerId, dedupedRoleIDs, callerPos)
	if err != nil {
		errMsg := err.Error()
		if strings.Contains(errMsg, "must contain all") || strings.Contains(errMsg, "not below your position") {
			return nil, connect.NewError(connect.CodeInvalidArgument, err)
		}
		slog.Error("reordering roles", "err", err, "user", userID, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// Invalidate permission cache for entire server.
	s.permCache.InvalidateServer(ctx, req.Msg.ServerId)
	s.audit(ctx, auditEntry{ServerID: req.Msg.ServerId, ActorID: userID, Action: auditRoleReorder})

	// Broadcast single ROLES_REORDERED event with full role list.
	protoRoles := make([]*v1.Role, len(roles))
	for i, r := range roles {
		protoRoles[i] = roleToProto(r)
	}
	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_ROLES_REORDERED,
		Timestamp: timestamppb.New(time.Now()),
		Payload: &v1.Event_RolesReordered{
			RolesReordered: &v1.RolesReorderedEvent{
				ServerId: req.Msg.ServerId,
				Roles:    protoRoles,
			},
		},
	}
	eventData, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling event", "err", err)
	} else {
		s.nc.Publish(subjects.ServerRole(req.Msg.ServerId), eventData)
	}

	return connect.NewResponse(&v1.ReorderRolesResponse{}), nil
}

// --- Proto conversion helpers ---

func roleToProto(r *models.Role) *v1.Role {
	return &v1.Role{
		Id:               r.ID,
		ServerId:         r.ServerID,
		Name:             r.Name,
		Permissions:      r.Permissions,
		Color:            int32(r.Color),
		Position:         int32(r.Position),
		IsSelfAssignable: r.IsSelfAssignable,
	}
}

func banToProto(b *models.Ban) *v1.Ban {
	ban := &v1.Ban{
		ServerId:  b.ServerID,
		UserId:    b.UserID,
		CreatedAt: timestamppb.New(b.CreatedAt),
	}
	if b.Reason != "" {
		ban.Reason = b.Reason
	}
	if b.BannedBy != nil {
		ban.BannedBy = *b.BannedBy
	}
	return ban
}

// memberToProto is a member as everyone in the server may see them, in
// MEMBER_JOIN and MEMBER_UPDATE broadcasts too. Onboarding and rules progress
// and timeouts are left out: memberToProtoFor adds them for who may see them.
func memberToProto(m *models.Member) *v1.Member {
	// @everyone role ID = server ID; always include it since every member
	// implicitly has this role, but it is not stored in member_roles.
	roleIDs := make([]string, 0, len(m.RoleIDs)+1)
	roleIDs = append(roleIDs, m.ServerID)
	roleIDs = append(roleIDs, m.RoleIDs...)

	return &v1.Member{
		UserId:   m.UserID,
		ServerId: m.ServerID,
		RoleIds:  roleIDs,
		Nickname: m.Nickname,
		JoinedAt: timestamppb.New(m.JoinedAt),
	}
}

// memberToProtoFor is a member as viewerID may see them: their own row
// carries their onboarding and rules progress, and timeouts show on their own
// row and to moderators (seesTimeouts).
func memberToProtoFor(m *models.Member, viewerID string, seesTimeouts bool) *v1.Member {
	pm := memberToProto(m)
	self := m.UserID == viewerID
	if m.TimedOutUntil != nil && (self || seesTimeouts) {
		pm.TimedOutUntil = timestamppb.New(*m.TimedOutUntil)
	}
	if !self {
		return pm
	}
	if m.OnboardingCompletedAt != nil {
		pm.OnboardingCompletedAt = timestamppb.New(*m.OnboardingCompletedAt)
	}
	if m.RulesAcknowledgedAt != nil {
		pm.RulesAcknowledgedAt = timestamppb.New(*m.RulesAcknowledgedAt)
	}
	return pm
}

// publishTimeout sends a member's timeout to who may see it, the member and
// whoever may time members out, as the MEMBER_UPDATE to the whole server
// leaves it out. A lifted timeout goes as one that ended now, which their
// clients can tell from one left out.
func (s *chatService) publishTimeout(ctx context.Context, m *models.Member, ownerID string) {
	recipients, err := s.roleStore.RoleHoldersOf(ctx, m.ServerID, permissions.TimeoutMembers)
	if err != nil {
		slog.Warn("listing moderators for timeout", "err", err, "server", m.ServerID)
	}
	pm := memberToProto(m)
	pm.TimedOutUntil = timestamppb.Now()
	if m.TimedOutUntil != nil {
		pm.TimedOutUntil = timestamppb.New(*m.TimedOutUntil)
	}
	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_MEMBER_UPDATE,
		Timestamp: timestamppb.Now(),
		Payload:   &v1.Event_MemberUpdate{MemberUpdate: pm},
	}
	recipients = append(recipients, m.UserID, ownerID)
	slices.Sort(recipients)
	subjectsTo := make([]string, 0, len(recipients))
	for _, userID := range slices.Compact(recipients) {
		subjectsTo = append(subjectsTo, subjects.UserSubscription(userID))
	}
	s.publishEvent(event, subjectsTo...)
}

// --- Stub handlers for new RPCs (to be implemented in later phases) ---

// BulkDeleteMessages is not yet implemented. When implemented, it must also
// clean up message_replies entries for each deleted message that has a reply_to_id,
// and claim each message's attachments with ReleaseMessageAttachments before
// deleting it, as DeleteMessage does (cleanup keeps reported ones as evidence).
func (s *chatService) BulkDeleteMessages(context.Context, *connect.Request[v1.BulkDeleteMessagesRequest]) (*connect.Response[v1.BulkDeleteMessagesResponse], error) {
	return nil, connect.NewError(connect.CodeUnimplemented, errors.New("not implemented"))
}

func (s *chatService) TimeoutMember(ctx context.Context, req *connect.Request[v1.TimeoutMemberRequest]) (*connect.Response[v1.TimeoutMemberResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ServerId == "" || req.Msg.UserId == "" || req.Msg.TimedOutUntil == nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id, user_id, and timed_out_until are required"))
	}

	if err := s.requireMembership(ctx, userID, req.Msg.ServerId); err != nil {
		return nil, err
	}

	// Cannot timeout yourself.
	if req.Msg.UserId == userID {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("cannot timeout yourself"))
	}

	callerPos, _, srv, err := s.requirePermission(ctx, userID, req.Msg.ServerId, permissions.TimeoutMembers)
	if err != nil {
		return nil, err
	}

	// Owner is immune to timeouts.
	if srv.OwnerID == req.Msg.UserId {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot timeout the server owner"))
	}

	// Verify target is a member.
	targetIsMember, err := s.chatStore.IsMember(ctx, req.Msg.UserId, req.Msg.ServerId)
	if err != nil {
		slog.Error("checking target membership", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if !targetIsMember {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("user is not a member of this server"))
	}

	// Hierarchy check: caller must outrank target.
	targetPos, err := s.getEffectivePosition(ctx, req.Msg.UserId, req.Msg.ServerId)
	if err != nil {
		return nil, err
	}
	if callerPos <= targetPos {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot timeout a member with equal or higher role"))
	}

	// Validate duration: max 28 days.
	timedOutUntil := req.Msg.TimedOutUntil.AsTime()
	maxTimeout := time.Now().Add(28 * 24 * time.Hour)
	if timedOutUntil.After(maxTimeout) {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("timeout duration cannot exceed 28 days"))
	}
	if timedOutUntil.Before(time.Now()) {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("timed_out_until must be in the future"))
	}

	// Set timeout in DB.
	if err := s.chatStore.SetMemberTimeout(ctx, req.Msg.ServerId, req.Msg.UserId, &timedOutUntil); err != nil {
		slog.Error("setting member timeout", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// Invalidate permission cache for the timed-out user.
	s.permCache.InvalidateUser(ctx, req.Msg.UserId, req.Msg.ServerId)
	s.audit(ctx, auditEntry{
		ServerID: req.Msg.ServerId, ActorID: userID, Action: auditMemberTimeout,
		TargetType: auditTargetUser, TargetID: req.Msg.UserId,
		Options: map[string]any{"until": timedOutUntil.UTC().Format(time.RFC3339)},
	})

	// Fetch updated member for response and event.
	member, err := s.chatStore.GetMember(ctx, req.Msg.UserId, req.Msg.ServerId)
	if err != nil {
		slog.Error("getting member after timeout", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	memberProto := memberToProto(member)

	// Publish MEMBER_UPDATE event.
	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_MEMBER_UPDATE,
		Timestamp: timestamppb.New(time.Now()),
		Payload:   &v1.Event_MemberUpdate{MemberUpdate: memberProto},
	}
	eventData, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling event", "err", err)
	} else {
		s.nc.Publish(subjects.ServerMember(req.Msg.ServerId), eventData)
	}

	// Publish PERMISSIONS_UPDATED signal (timeout affects permissions).
	s.publishPermissionsUpdated(req.Msg.ServerId)
	s.publishTimeout(ctx, member, srv.OwnerID)

	// Emit system message (config-aware: channel routing, enable/disable, templates).
	durationSeconds := int(time.Until(timedOutUntil).Seconds())
	s.publishServerSystemMessage(ctx, req.Msg.ServerId,
		uint32(v1.MessageType_MESSAGE_TYPE_MEMBER_KICK), "timeout",
		MemberKickContent{UserID: req.Msg.UserId, ActorID: userID, Action: "timeout", DurationSeconds: durationSeconds},
		map[string]string{
			"user":     s.resolveDisplayName(ctx, req.Msg.UserId, req.Msg.ServerId),
			"actor":    s.resolveDisplayName(ctx, userID, req.Msg.ServerId),
			"duration": fmt.Sprintf("%ds", durationSeconds),
		},
	)

	return connect.NewResponse(&v1.TimeoutMemberResponse{
		Member: memberToProtoFor(member, userID, true),
	}), nil
}

func (s *chatService) RemoveTimeout(ctx context.Context, req *connect.Request[v1.RemoveTimeoutRequest]) (*connect.Response[v1.RemoveTimeoutResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ServerId == "" || req.Msg.UserId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id and user_id are required"))
	}

	if err := s.requireMembership(ctx, userID, req.Msg.ServerId); err != nil {
		return nil, err
	}

	callerPos, _, srv, err := s.requirePermission(ctx, userID, req.Msg.ServerId, permissions.TimeoutMembers)
	if err != nil {
		return nil, err
	}

	// Verify target is a member.
	targetIsMember, err := s.chatStore.IsMember(ctx, req.Msg.UserId, req.Msg.ServerId)
	if err != nil {
		slog.Error("checking target membership", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	if !targetIsMember {
		return nil, connect.NewError(connect.CodeNotFound, errors.New("user is not a member of this server"))
	}

	// Hierarchy check: caller must outrank the target (consistent with TimeoutMember).
	targetPos, posErr := s.getEffectivePosition(ctx, req.Msg.UserId, req.Msg.ServerId)
	if posErr != nil {
		return nil, posErr
	}
	if callerPos <= targetPos {
		return nil, connect.NewError(connect.CodePermissionDenied, errors.New("cannot remove timeout of a member with equal or higher role"))
	}

	// Clear timeout in DB.
	if err := s.chatStore.SetMemberTimeout(ctx, req.Msg.ServerId, req.Msg.UserId, nil); err != nil {
		slog.Error("removing member timeout", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}

	// Invalidate permission cache for the user.
	s.permCache.InvalidateUser(ctx, req.Msg.UserId, req.Msg.ServerId)
	s.audit(ctx, auditEntry{
		ServerID: req.Msg.ServerId, ActorID: userID, Action: auditMemberTimeoutRemove,
		TargetType: auditTargetUser, TargetID: req.Msg.UserId,
	})

	// Fetch updated member for response and event.
	member, err := s.chatStore.GetMember(ctx, req.Msg.UserId, req.Msg.ServerId)
	if err != nil {
		slog.Error("getting member after timeout removal", "err", err, "user", req.Msg.UserId, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	memberProto := memberToProto(member)

	// Publish MEMBER_UPDATE event.
	event := &v1.Event{
		Id:        models.NewID(),
		Type:      v1.EventType_EVENT_TYPE_MEMBER_UPDATE,
		Timestamp: timestamppb.New(time.Now()),
		Payload:   &v1.Event_MemberUpdate{MemberUpdate: memberProto},
	}
	eventData, err := proto.Marshal(event)
	if err != nil {
		slog.Error("marshaling event", "err", err)
	} else {
		s.nc.Publish(subjects.ServerMember(req.Msg.ServerId), eventData)
	}

	// Publish PERMISSIONS_UPDATED signal (timeout removal affects permissions).
	s.publishPermissionsUpdated(req.Msg.ServerId)
	s.publishTimeout(ctx, member, srv.OwnerID)

	return connect.NewResponse(&v1.RemoveTimeoutResponse{
		Member: memberToProtoFor(member, userID, true),
	}), nil
}

// ListAuditLog returns a server's audit log, newest first, to members with
// View Audit Log. A page ends before req.cursor, an entry ID.
func (s *chatService) ListAuditLog(ctx context.Context, req *connect.Request[v1.ListAuditLogRequest]) (*connect.Response[v1.ListAuditLogResponse], error) {
	userID, ok := auth.UserIDFromContext(ctx)
	if !ok {
		return nil, connect.NewError(connect.CodeUnauthenticated, errors.New("missing user"))
	}
	if req.Msg.ServerId == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("server_id is required"))
	}
	if len(req.Msg.Cursor) > 26 || len(req.Msg.ActorId) > 26 || len(req.Msg.Action) > 64 {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("invalid cursor or filter"))
	}

	if err := s.requireMembership(ctx, userID, req.Msg.ServerId); err != nil {
		return nil, err
	}
	_, perms, _, err := s.requirePermission(ctx, userID, req.Msg.ServerId, permissions.ViewAuditLog)
	if err != nil {
		return nil, err
	}

	limit := int(req.Msg.Limit)
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	// One more than asked says whether there is another page.
	entries, err := s.auditStore.ListEntries(ctx, req.Msg.ServerId, store.AuditLogFilter{
		Before:  req.Msg.Cursor,
		Action:  req.Msg.Action,
		ActorID: req.Msg.ActorId,
	}, limit+1)
	if err != nil {
		slog.Error("listing audit log", "err", err, "server", req.Msg.ServerId)
		return nil, connect.NewError(connect.CodeInternal, errors.New("internal error"))
	}
	hasMore := len(entries) > limit
	if hasMore {
		entries = entries[:limit]
	}

	// An entry about a channel the caller can't see keeps the channel's and
	// its members' names from them, whatever the channel was when the entry
	// was written. A deleted channel goes by whether it was private then.
	// Administrators see every channel, deleted ones included.
	admin := permissions.Has(perms, permissions.Administrator)
	var visible map[string]bool
	exists := map[string]bool{}
	out := make([]*v1.AuditLogEntry, len(entries))
	for i, e := range entries {
		out[i] = auditEntryToProto(e)
		channelID, wasPrivate := auditEntryChannel(e)
		if admin || channelID == "" {
			continue
		}
		if visible == nil {
			if visible, err = s.visibleChannelIDs(ctx, userID, req.Msg.ServerId); err != nil {
				return nil, err
			}
		}
		if visible[channelID] {
			continue
		}
		live, known := exists[channelID]
		if !known {
			_, getErr := s.chatStore.GetChannel(ctx, channelID)
			live = !errors.Is(getErr, store.ErrNotFound) // on doubt, hide it
			exists[channelID] = live
		}
		if live || wasPrivate {
			out[i].Metadata = redactedAuditMetadata
		}
	}
	return connect.NewResponse(&v1.ListAuditLogResponse{Entries: out, HasMore: hasMore}), nil
}

// auditEntryChannel is the channel an entry is about, if any (its target, or
// the channel its options name), and whether it was private then.
func auditEntryChannel(e *models.AuditLogEntry) (id string, wasPrivate bool) {
	isTarget := e.TargetType != nil && *e.TargetType == auditTargetChannel && e.TargetID != nil
	if !isTarget && !bytes.Contains(e.Metadata, []byte(`"channel_id"`)) {
		return "", false
	}
	var meta auditMetadata
	if len(e.Metadata) > 0 {
		_ = json.Unmarshal(e.Metadata, &meta)
	}
	wasPrivate = meta.Options[auditPrivateOption] == true
	if isTarget {
		return *e.TargetID, wasPrivate
	}
	id, _ = meta.Options["channel_id"].(string)
	return id, wasPrivate
}

func auditEntryToProto(e *models.AuditLogEntry) *v1.AuditLogEntry {
	pe := &v1.AuditLogEntry{
		Id:        e.ID,
		ServerId:  e.ServerID,
		Action:    e.Action,
		ActorId:   e.ActorID,
		Metadata:  string(e.Metadata),
		CreatedAt: timestamppb.New(e.CreatedAt),
	}
	if e.TargetID != nil {
		pe.TargetId = *e.TargetID
	}
	if e.TargetType != nil {
		pe.TargetType = *e.TargetType
	}
	return pe
}

// auditRole is a role as an entry names it: its ID, and its name then, shown
// once it is deleted.
type auditRole struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// roleDiff is the roles in after but not before, and in before but not after.
func roleDiff(before, after []*models.Role) (added, removed []auditRole) {
	added, removed = []auditRole{}, []auditRole{}
	has := func(list []*models.Role, id string) bool {
		return slices.ContainsFunc(list, func(r *models.Role) bool { return r.ID == id })
	}
	for _, r := range after {
		if !has(before, r.ID) {
			added = append(added, auditRole{r.ID, r.Name})
		}
	}
	for _, r := range before {
		if !has(after, r.ID) {
			removed = append(removed, auditRole{r.ID, r.Name})
		}
	}
	return added, removed
}
