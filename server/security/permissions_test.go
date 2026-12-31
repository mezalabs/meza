//go:build integration

package security

import (
	"context"
	"slices"
	"testing"

	"connectrpc.com/connect"
	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/permissions"
)

// Change only SendMessages while the member and channel remain accessible.
func TestPermissionCacheStaleWindow(t *testing.T) {
	ctx := context.Background()
	suffix := uniqueSuffix(t)

	// Owner creates server + channel.
	owner := registerUser(t, "perm_own_"+suffix)
	serverID := mustCreateServer(t, owner.AccessToken)
	channelID := mustCreateChannel(t, owner.AccessToken, serverID)

	// Member joins the server.
	member := registerUser(t, "perm_mem_"+suffix)
	inviteCode := mustCreateInvite(t, owner.AccessToken, serverID)
	mustJoinServer(t, member.AccessToken, inviteCode)

	// Member sends a message to warm the permission cache.
	mustSendMessage(t, member.AccessToken, channelID, []byte("cache warming message"))

	chat := newChatClient()
	_, err := chat.SetPermissionOverride(ctx, authedRequest(owner.AccessToken, &v1.SetPermissionOverrideRequest{TargetId: channelID, UserId: member.UserID, Deny: permissions.SendMessages}))
	if err != nil {
		t.Fatalf("set channel override: %v", err)
	}
	_, err = chat.SendMessage(ctx, authedRequest(member.AccessToken, &v1.SendMessageRequest{ChannelId: channelID, EncryptedContent: []byte("denied"), Nonce: uniqueSuffix(t)}))
	requireRPCMessage(t, "SendMessage after permission change", err, connect.CodePermissionDenied, "missing SendMessages permission")
	// Undo the override and prove recovery before testing the distinct kick guard.
	_, err = chat.DeletePermissionOverride(ctx, authedRequest(owner.AccessToken, &v1.DeletePermissionOverrideRequest{TargetId: channelID, UserId: member.UserID}))
	if err != nil {
		t.Fatal(err)
	}
	mustSendMessage(t, member.AccessToken, channelID, []byte("restored permission"))
	_, err = chat.KickMember(ctx, authedRequest(owner.AccessToken, &v1.KickMemberRequest{
		ServerId: serverID,
		UserId:   member.UserID,
	}))
	if err != nil {
		t.Fatalf("KickMember: %v", err)
	}

	// Immediately try to send a message as the kicked member.
	_, err = chat.SendMessage(ctx, authedRequest(member.AccessToken, &v1.SendMessageRequest{
		ChannelId:        channelID,
		EncryptedContent: []byte("post-kick message"),
		Nonce:            uniqueSuffix(t),
	}))
	requireRPCCode(t, "SendMessage after kick", err, connect.CodePermissionDenied)
}

// A role denied Connect on a voice channel being refused by JoinVoiceChannel
// is checked in server/cmd/voice/connect_override_pg_test.go
// (TestJoinRefusedWhenRoleDeniedConnect), on the real stores. It runs in CI.

// SetMemberRoles is the administrative RPC, not the onboarding selector.
func TestMemberCannotAdministerRoles(t *testing.T) {
	ctx := context.Background()
	suffix := uniqueSuffix(t)

	// Owner creates server.
	owner := registerUser(t, "sar_own_"+suffix)
	serverID := mustCreateServer(t, owner.AccessToken)
	chat := newChatClient()

	// Owner creates a self-assignable role with Administrator permission.
	roleResp, err := chat.CreateRole(ctx, authedRequest(owner.AccessToken, &v1.CreateRoleRequest{
		ServerId:         serverID,
		Name:             "Self-Admin-" + uniqueSuffix(t),
		Permissions:      permissions.Administrator,
		IsSelfAssignable: true,
	}))
	if err != nil {
		t.Fatalf("CreateRole: %v", err)
	}
	roleID := roleResp.Msg.Role.Id

	// Member joins the server.
	member := registerUser(t, "sar_mem_"+suffix)
	inviteCode := mustCreateInvite(t, owner.AccessToken, serverID)
	mustJoinServer(t, member.AccessToken, inviteCode)

	// Member tries to self-assign the admin role.
	_, err = chat.SetMemberRoles(ctx, authedRequest(member.AccessToken, &v1.SetMemberRolesRequest{
		ServerId: serverID,
		UserId:   member.UserID,
		RoleIds:  []string{roleID},
	}))
	requireRPCMessage(t, "SetMemberRoles requires ManageRoles", err, connect.CodePermissionDenied, "missing permission")
}

// Onboarding should persist a permitted role and skip a non-selectable one.
// Neither fixture grants privileges; this is a test of selection, not escalation.
func TestOnboardingRoleSelection(t *testing.T) {
	owner := registerUser(t, uniqueSuffix(t))
	member := registerUser(t, uniqueSuffix(t))
	serverID := mustCreateServer(t, owner.AccessToken)
	chat := newChatClient()
	ctx := t.Context()
	enabled := true
	_, err := chat.UpdateServer(ctx, authedRequest(owner.AccessToken, &v1.UpdateServerRequest{ServerId: serverID, OnboardingEnabled: &enabled}))
	if err != nil {
		t.Fatal(err)
	}
	role := func(name string, selectable bool) string {
		t.Helper()
		r, err := chat.CreateRole(ctx, authedRequest(owner.AccessToken, &v1.CreateRoleRequest{ServerId: serverID, Name: name, IsSelfAssignable: selectable}))
		if err != nil {
			t.Fatal(err)
		}
		return r.Msg.Role.Id
	}
	allowed, restricted := role("Opt-in", true), role("Staff assigned", false)
	mustJoinServer(t, member.AccessToken, mustCreateInvite(t, owner.AccessToken, serverID))
	r, err := chat.CompleteOnboarding(ctx, authedRequest(member.AccessToken, &v1.CompleteOnboardingRequest{ServerId: serverID, RoleIds: []string{restricted, allowed}}))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(r.Msg.SkippedRoleIds, []string{restricted}) {
		t.Fatalf("wrong skipped roles: %v", r.Msg.SkippedRoleIds)
	}
	members, err := chat.ListMembers(ctx, authedRequest(owner.AccessToken, &v1.ListMembersRequest{ServerId: serverID}))
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range members.Msg.Members {
		if m.UserId == member.UserID {
			if !slices.Contains(m.RoleIds, allowed) || slices.Contains(m.RoleIds, restricted) {
				t.Fatal("incorrect persisted role selection")
			}
			return
		}
	}
	t.Fatal("member missing after onboarding")
}
