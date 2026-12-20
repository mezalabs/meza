package main

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/testutil"
)

// A moderator with every power but Administrator has none of them while timed
// out: not over other members, not over whoever timed them out, not to lift
// the timeout. They get them back when it ends.
func TestTimedOutModeratorHasNoServerPowers(t *testing.T) {
	ctx := context.Background()
	client, chatStore, roleStore, banStore := setupModerationTestServer(t)

	ownerID, seniorID, modID, memberID := models.NewID(), models.NewID(), models.NewID(), models.NewID()
	created, err := client.CreateServer(ctx, testutil.AuthedRequest(t, ownerID, &v1.CreateServerRequest{Name: "srv"}))
	if err != nil {
		t.Fatal(err)
	}
	serverID := created.Msg.Server.Id
	var channelID string
	for id := range chatStore.channels {
		channelID = id
	}

	seniorRole, modRole, lowRole := models.NewID(), models.NewID(), models.NewID()
	for _, r := range []*models.Role{
		{ID: seniorRole, Position: 10, Permissions: permissions.TimeoutMembers},
		{ID: modRole, Position: 5, Permissions: permissions.AllPermissions &^ permissions.Administrator},
		{ID: lowRole, Position: 1},
	} {
		r.ServerID = serverID
		if _, err := roleStore.CreateRole(ctx, r); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{seniorID, modID, memberID} {
		if err := chatStore.AddMember(ctx, id, serverID); err != nil {
			t.Fatal(err)
		}
	}
	roleStore.assignRoles(serverID, seniorID, []string{seniorRole})
	roleStore.assignRoles(serverID, modID, []string{modRole})

	timeout := func(callerID, targetID string) error {
		_, err := client.TimeoutMember(ctx, testutil.AuthedRequest(t, callerID, &v1.TimeoutMemberRequest{
			ServerId: serverID, UserId: targetID, TimedOutUntil: timestamppb.New(time.Now().Add(time.Hour)),
		}))
		return err
	}
	removeTimeout := func(callerID, targetID string) error {
		_, err := client.RemoveTimeout(ctx, testutil.AuthedRequest(t, callerID, &v1.RemoveTimeoutRequest{ServerId: serverID, UserId: targetID}))
		return err
	}
	kick := func(callerID, targetID string) error {
		_, err := client.KickMember(ctx, testutil.AuthedRequest(t, callerID, &v1.KickMemberRequest{ServerId: serverID, UserId: targetID}))
		return err
	}
	ban := func(callerID, targetID string) error {
		_, err := client.BanMember(ctx, testutil.AuthedRequest(t, callerID, &v1.BanMemberRequest{ServerId: serverID, UserId: targetID}))
		return err
	}

	if err := timeout(seniorID, modID); err != nil {
		t.Fatalf("senior times out the moderator: %v", err)
	}
	// Whoever timed them out no longer outranks them, so only the timeout
	// stands between them.
	roleStore.assignRoles(serverID, seniorID, nil)

	name := "renamed"
	for what, call := range map[string]func() error{
		"lift own timeout":        func() error { return removeTimeout(modID, modID) },
		"kick who timed them out": func() error { return kick(modID, seniorID) },
		"ban who timed them out":  func() error { return ban(modID, seniorID) },
		"time out who did it":     func() error { return timeout(modID, seniorID) },
		"kick a member":           func() error { return kick(modID, memberID) },
		"ban a member":            func() error { return ban(modID, memberID) },
		"time out a member":       func() error { return timeout(modID, memberID) },
		"lift a member's timeout": func() error { return removeTimeout(modID, memberID) },
		"unban": func() error {
			_, err := client.UnbanMember(ctx, testutil.AuthedRequest(t, modID, &v1.UnbanMemberRequest{ServerId: serverID, UserId: memberID}))
			return err
		},
		"list bans": func() error {
			_, err := client.ListBans(ctx, testutil.AuthedRequest(t, modID, &v1.ListBansRequest{ServerId: serverID}))
			return err
		},
		"assign a role": func() error {
			_, err := client.SetMemberRoles(ctx, testutil.AuthedRequest(t, modID, &v1.SetMemberRolesRequest{ServerId: serverID, UserId: memberID, RoleIds: []string{lowRole}}))
			return err
		},
		"create a role": func() error {
			_, err := client.CreateRole(ctx, testutil.AuthedRequest(t, modID, &v1.CreateRoleRequest{ServerId: serverID, Name: name}))
			return err
		},
		"edit a role": func() error {
			_, err := client.UpdateRole(ctx, testutil.AuthedRequest(t, modID, &v1.UpdateRoleRequest{RoleId: lowRole, Name: &name}))
			return err
		},
		"delete a role": func() error {
			_, err := client.DeleteRole(ctx, testutil.AuthedRequest(t, modID, &v1.DeleteRoleRequest{RoleId: lowRole}))
			return err
		},
		"reorder roles": func() error {
			_, err := client.ReorderRoles(ctx, testutil.AuthedRequest(t, modID, &v1.ReorderRolesRequest{ServerId: serverID, RoleIds: []string{lowRole}}))
			return err
		},
		"set an override": func() error {
			_, err := client.SetPermissionOverride(ctx, testutil.AuthedRequest(t, modID, &v1.SetPermissionOverrideRequest{TargetId: channelID, RoleId: lowRole, Deny: permissions.SendMessages}))
			return err
		},
		"create a channel": func() error {
			_, err := client.CreateChannel(ctx, testutil.AuthedRequest(t, modID, &v1.CreateChannelRequest{ServerId: serverID, Name: name, Type: v1.ChannelType_CHANNEL_TYPE_TEXT}))
			return err
		},
		"edit a channel": func() error {
			_, err := client.UpdateChannel(ctx, testutil.AuthedRequest(t, modID, &v1.UpdateChannelRequest{ChannelId: channelID, Name: &name}))
			return err
		},
		"delete a channel": func() error {
			_, err := client.DeleteChannel(ctx, testutil.AuthedRequest(t, modID, &v1.DeleteChannelRequest{ChannelId: channelID}))
			return err
		},
		"edit the server": func() error {
			_, err := client.UpdateServer(ctx, testutil.AuthedRequest(t, modID, &v1.UpdateServerRequest{ServerId: serverID, Name: &name}))
			return err
		},
		"create an invite": func() error {
			_, err := client.CreateInvite(ctx, testutil.AuthedRequest(t, modID, &v1.CreateInviteRequest{ServerId: serverID}))
			return err
		},
		"rename a member": func() error {
			_, err := client.UpdateMember(ctx, testutil.AuthedRequest(t, modID, &v1.UpdateMemberRequest{ServerId: serverID, UserId: memberID, Nickname: &name}))
			return err
		},
	} {
		if err := call(); connect.CodeOf(err) != connect.CodePermissionDenied {
			t.Errorf("%s while timed out: err = %v, want PermissionDenied", what, err)
		}
	}
	for _, id := range []string{seniorID, memberID} {
		if ok, _ := chatStore.IsMember(ctx, id, serverID); !ok {
			t.Errorf("%s was removed", id)
		}
		if banned, _ := banStore.IsBanned(ctx, serverID, id); banned {
			t.Errorf("%s was banned", id)
		}
	}

	// An expired timeout is no timeout, and neither is a lifted one.
	past := time.Now().Add(-time.Second)
	_ = chatStore.SetMemberTimeout(ctx, serverID, modID, &past)
	if err := timeout(modID, memberID); err != nil {
		t.Errorf("after the timeout expired: %v", err)
	}
	if err := timeout(ownerID, modID); err != nil {
		t.Fatal(err)
	}
	if err := removeTimeout(ownerID, modID); err != nil {
		t.Fatal(err)
	}
	if err := kick(modID, memberID); err != nil {
		t.Errorf("after the timeout was lifted: %v", err)
	}

	// Administrators are exempt, and so is an owner whose row carries one.
	if _, err := roleStore.UpdateRole(ctx, modRole, nil, ptr(permissions.Administrator), nil, nil); err != nil {
		t.Fatal(err)
	}
	until := time.Now().Add(time.Hour)
	_ = chatStore.SetMemberTimeout(ctx, serverID, modID, &until)
	_ = chatStore.SetMemberTimeout(ctx, serverID, ownerID, &until)
	if err := timeout(modID, seniorID); err != nil {
		t.Errorf("timed-out administrator: %v", err)
	}
	if err := kick(ownerID, seniorID); err != nil {
		t.Errorf("timed-out owner: %v", err)
	}
}

func ptr[T any](v T) *T { return &v }

// SetMemberRoles checks the timeout again under lock, so one that lands after
// requirePermission still stops the change.
func TestAuthorizeRoleChangeTimedOutCaller(t *testing.T) {
	change := store.RoleChange{
		Caller:         []*models.Role{{Position: 5, Permissions: permissions.ManageRoles}},
		Requested:      []*models.Role{{Position: 1}},
		CallerTimedOut: true,
	}
	if err := authorizeRoleChange(change); connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Errorf("timed-out caller: err = %v, want PermissionDenied", err)
	}
	change.CallerTimedOut = false
	if err := authorizeRoleChange(change); err != nil {
		t.Errorf("caller: %v", err)
	}
	change.CallerTimedOut = true
	change.Caller[0].Permissions = permissions.Administrator
	if err := authorizeRoleChange(change); err != nil {
		t.Errorf("timed-out administrator: %v", err)
	}
}

// A report against a moderator skips the server's queue even while they are
// timed out: they could dismiss it once the timeout ends.
func TestReportAgainstTimedOutModeratorSkipsServerQueue(t *testing.T) {
	ctx := context.Background()
	roleStore := newMockRoleStore()
	chatStore := newMockChatStore(roleStore)
	svc := newTestChatService(chatServiceConfig{ChatStore: chatStore, RoleStore: roleStore, PermCache: permissions.NewCache(nil)})
	ownerID, modID, memberID := models.NewID(), models.NewID(), models.NewID()
	srv, _ := chatStore.CreateServer(ctx, "srv", ownerID, nil, false)
	roleID := models.NewID()
	_, _ = roleStore.CreateRole(ctx, &models.Role{ID: roleID, ServerID: srv.ID, Position: 1, Permissions: permissions.ManageReports})
	for _, id := range []string{modID, memberID} {
		_ = chatStore.AddMember(ctx, id, srv.ID)
	}
	roleStore.assignRoles(srv.ID, modID, []string{roleID})
	until := time.Now().Add(time.Hour)
	_ = chatStore.SetMemberTimeout(ctx, srv.ID, modID, &until)

	if got := svc.routeReport(ctx, memberID, modID, srv.ID, "spam"); got != "" {
		t.Errorf("report against a timed-out moderator went to server %q, want the platform queue", got)
	}
	if got := svc.routeReport(ctx, modID, memberID, srv.ID, "spam"); got != srv.ID {
		t.Errorf("report against a member went to %q, want the server's queue", got)
	}
}
