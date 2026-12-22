package main

import (
	"context"
	"testing"

	"connectrpc.com/connect"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/testutil"
)

func setupMoveChannelTest(t *testing.T) (mezav1connect.ChatServiceClient, *mockChatStore, *mockRoleStore, string, string, string) {
	t.Helper()
	client, chatStore, roleStore, _ := setupModerationTestServer(t)
	ownerID := models.NewID()
	srvResp, err := client.CreateServer(context.Background(), testutil.AuthedRequest(t, ownerID, &v1.CreateServerRequest{Name: "Move"}))
	if err != nil {
		t.Fatalf("CreateServer: %v", err)
	}
	serverID := srvResp.Msg.Server.Id
	chResp, err := client.CreateChannel(context.Background(), testutil.AuthedRequest(t, ownerID, &v1.CreateChannelRequest{
		ServerId: serverID,
		Name:     "general-2",
		Type:     v1.ChannelType_CHANNEL_TYPE_TEXT,
	}))
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	return client, chatStore, roleStore, serverID, chResp.Msg.Channel.Id, ownerID
}

// memberWith adds a member holding a role with perms.
func memberWith(t *testing.T, chatStore *mockChatStore, roleStore *mockRoleStore, serverID string, perms int64) string {
	t.Helper()
	userID := models.NewID()
	chatStore.AddMember(context.Background(), userID, serverID)
	if perms != 0 {
		roleID := models.NewID()
		roleStore.CreateRole(context.Background(), &models.Role{ID: roleID, ServerID: serverID, Name: "r", Position: 5, Permissions: perms})
		roleStore.assignRoles(serverID, userID, []string{roleID})
	}
	return userID
}

func TestMoveChannelNeedsManageChannels(t *testing.T) {
	client, chatStore, roleStore, serverID, channelID, _ := setupMoveChannelTest(t)
	userID := memberWith(t, chatStore, roleStore, serverID, permissions.ManageRoles)

	_, err := client.MoveChannel(context.Background(), testutil.AuthedRequest(t, userID, &v1.MoveChannelRequest{
		ChannelId:      channelID,
		ChannelGroupId: "g",
	}))
	if connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Fatalf("err = %v, want PermissionDenied", err)
	}
	if chatStore.lastMove != nil {
		t.Fatal("store was called without ManageChannels")
	}
}

func TestMoveChannelPassesManageRoles(t *testing.T) {
	for _, tt := range []struct {
		name  string
		perms int64
		want  bool
	}{
		{"ManageChannels only", permissions.ManageChannels, false},
		{"ManageChannels and ManageRoles", permissions.ManageChannels | permissions.ManageRoles, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			client, chatStore, roleStore, serverID, channelID, ownerID := setupMoveChannelTest(t)
			userID := memberWith(t, chatStore, roleStore, serverID, tt.perms)
			anchor, err := client.CreateChannel(context.Background(), testutil.AuthedRequest(t, ownerID, &v1.CreateChannelRequest{
				ServerId: serverID, Name: "anchor", Type: v1.ChannelType_CHANNEL_TYPE_TEXT,
			}))
			if err != nil {
				t.Fatalf("CreateChannel: %v", err)
			}

			before := anchor.Msg.Channel.Id
			resp, err := client.MoveChannel(context.Background(), testutil.AuthedRequest(t, userID, &v1.MoveChannelRequest{
				ChannelId:       channelID,
				ChannelGroupId:  "g",
				BeforeChannelId: &before,
			}))
			if err != nil {
				t.Fatalf("MoveChannel: %v", err)
			}
			m := chatStore.lastMove
			if m == nil || m.serverID != serverID || m.channelID != channelID || m.groupID != "g" || m.beforeID != before {
				t.Fatalf("store call = %+v", m)
			}
			if m.mayCopyOverrides != tt.want {
				t.Errorf("mayCopyOverrides = %v, want %v", m.mayCopyOverrides, tt.want)
			}
			if len(resp.Msg.Channels) != 1 || resp.Msg.Channels[0].GetChannelGroupId() != "g" {
				t.Errorf("response channels = %v", resp.Msg.Channels)
			}
		})
	}
}

func TestMoveChannelNotMember(t *testing.T) {
	client, chatStore, _, _, channelID, _ := setupMoveChannelTest(t)
	_, err := client.MoveChannel(context.Background(), testutil.AuthedRequest(t, models.NewID(), &v1.MoveChannelRequest{
		ChannelId: channelID,
	}))
	if err == nil || chatStore.lastMove != nil {
		t.Fatalf("non-member move: err = %v, store called = %v", err, chatStore.lastMove != nil)
	}
}
