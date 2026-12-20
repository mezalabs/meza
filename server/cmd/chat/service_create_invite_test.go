package main

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/testutil"
)

// Create Invite works from @everyone or from a role, and not while timed out.
// Nothing else @everyone holds becomes a power.
func TestCreateInvitePermissionSources(t *testing.T) {
	ctx := context.Background()
	tests := []struct {
		name           string
		everyone, role int64
		timedOut       bool
		want           bool
	}{
		{"from @everyone", permissions.CreateInvite, 0, false, true},
		{"from a role", 0, permissions.CreateInvite, false, true},
		{"from neither", permissions.DefaultEveryonePermissions &^ permissions.CreateInvite, 0, false, false},
		{"from @everyone, timed out", permissions.CreateInvite, 0, true, false},
		{"from a role, timed out", 0, permissions.CreateInvite, true, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			client, chatStore, roleStore, _ := setupModerationTestServer(t)
			ownerID, memberID, roleID := models.NewID(), models.NewID(), models.NewID()
			created, err := client.CreateServer(ctx, testutil.AuthedRequest(t, ownerID, &v1.CreateServerRequest{Name: "srv"}))
			if err != nil {
				t.Fatal(err)
			}
			serverID := created.Msg.Server.Id
			if _, err := roleStore.UpdateRole(ctx, serverID, nil, &tt.everyone, nil, nil); err != nil {
				t.Fatal(err)
			}
			if _, err := roleStore.CreateRole(ctx, &models.Role{ID: roleID, ServerID: serverID, Position: 1, Permissions: tt.role}); err != nil {
				t.Fatal(err)
			}
			if err := chatStore.AddMember(ctx, memberID, serverID); err != nil {
				t.Fatal(err)
			}
			roleStore.assignRoles(serverID, memberID, []string{roleID})
			if tt.timedOut {
				until := time.Now().Add(time.Hour)
				if err := chatStore.SetMemberTimeout(ctx, serverID, memberID, &until); err != nil {
					t.Fatal(err)
				}
			}

			_, err = client.CreateInvite(ctx, testutil.AuthedRequest(t, memberID, &v1.CreateInviteRequest{ServerId: serverID}))
			if tt.want && err != nil {
				t.Errorf("CreateInvite: %v", err)
			}
			if !tt.want && connect.CodeOf(err) != connect.CodePermissionDenied {
				t.Errorf("CreateInvite err = %v, want PermissionDenied", err)
			}
		})
	}
}

// An @everyone role that was given moderator bits still hands them to nobody.
func TestEveryoneGrantsNoModeratorPowers(t *testing.T) {
	ctx := context.Background()
	client, chatStore, roleStore, _ := setupModerationTestServer(t)
	ownerID, memberID := models.NewID(), models.NewID()
	created, err := client.CreateServer(ctx, testutil.AuthedRequest(t, ownerID, &v1.CreateServerRequest{Name: "srv"}))
	if err != nil {
		t.Fatal(err)
	}
	serverID := created.Msg.Server.Id
	all := permissions.AllPermissions &^ permissions.Administrator
	if _, err := roleStore.UpdateRole(ctx, serverID, nil, &all, nil, nil); err != nil {
		t.Fatal(err)
	}
	if err := chatStore.AddMember(ctx, memberID, serverID); err != nil {
		t.Fatal(err)
	}
	name := "x"
	for what, call := range map[string]func() error{
		"create a channel": func() error {
			_, err := client.CreateChannel(ctx, testutil.AuthedRequest(t, memberID, &v1.CreateChannelRequest{ServerId: serverID, Name: name, Type: v1.ChannelType_CHANNEL_TYPE_TEXT}))
			return err
		},
		"create a role": func() error {
			_, err := client.CreateRole(ctx, testutil.AuthedRequest(t, memberID, &v1.CreateRoleRequest{ServerId: serverID, Name: name}))
			return err
		},
		"edit the server": func() error {
			_, err := client.UpdateServer(ctx, testutil.AuthedRequest(t, memberID, &v1.UpdateServerRequest{ServerId: serverID, Name: &name}))
			return err
		},
	} {
		if err := call(); connect.CodeOf(err) != connect.CodePermissionDenied {
			t.Errorf("%s: err = %v, want PermissionDenied", what, err)
		}
	}
}
