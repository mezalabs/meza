package main

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/subjects"
	"github.com/mezalabs/meza/internal/testutil"
)

// Every permission change that publishes PERMISSIONS_UPDATED (overrides,
// "Sync permissions", role edits and deletes, member roles, category
// deletes) also tells the gateways to re-check which channels' live events
// the server's members receive.
func TestPublishPermissionsUpdatedSignalsGateways(t *testing.T) {
	nc := testutil.StartTestNATS(t)
	sub, err := nc.SubscribeSync(subjects.ServerAccessWildcard())
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	svc := &chatService{nc: nc}
	serverID := models.NewID()

	svc.publishPermissionsUpdated(context.Background(), serverID, models.NewID())
	nc.Flush()

	msg, err := sub.NextMsg(2 * time.Second)
	if err != nil {
		t.Fatalf("no server access signal: %v", err)
	}
	if msg.Subject != subjects.ServerAccess(serverID) {
		t.Errorf("subject = %q, want %q", msg.Subject, subjects.ServerAccess(serverID))
	}
	if len(msg.Data) != 0 {
		t.Errorf("payload = %q, want none", msg.Data)
	}
}

// Creating a channel and changing its privacy are announced by no
// PERMISSIONS_UPDATED, so they signal the gateways themselves. It is also
// what subscribes a new channel's creator.
func TestChannelChangesSignalGateways(t *testing.T) {
	nc := testutil.StartTestNATS(t)
	sub, err := nc.SubscribeSync(subjects.ServerAccessWildcard())
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	roleStore := newMockRoleStore()
	svc := newChatService(chatServiceConfig{
		ChatStore:               newMockChatStore(roleStore),
		MessageStore:            newMockMessageStore(),
		RoleStore:               roleStore,
		PermissionOverrideStore: &mockPermissionOverrideStore{},
		NC:                      nc,
		PermCache:               permissions.NewCache(nil),
	})
	ctx := auth.ContextWithUserID(context.Background(), models.NewID())
	server, err := svc.CreateServer(ctx, connect.NewRequest(&v1.CreateServerRequest{Name: "srv"}))
	if err != nil {
		t.Fatalf("CreateServer: %v", err)
	}
	serverID := server.Msg.Server.Id
	expect := func(what string) {
		t.Helper()
		msg, err := sub.NextMsg(2 * time.Second)
		if err != nil {
			t.Fatalf("%s: no server access signal: %v", what, err)
		}
		if msg.Subject != subjects.ServerAccess(serverID) {
			t.Errorf("%s: subject = %q", what, msg.Subject)
		}
	}

	channel, err := svc.CreateChannel(ctx, connect.NewRequest(&v1.CreateChannelRequest{ServerId: serverID, Name: "new", Type: v1.ChannelType_CHANNEL_TYPE_TEXT}))
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	expect("channel created")
	private := true
	if _, err := svc.UpdateChannel(ctx, connect.NewRequest(&v1.UpdateChannelRequest{ChannelId: channel.Msg.Channel.Id, IsPrivate: &private})); err != nil {
		t.Fatalf("UpdateChannel: %v", err)
	}
	expect("made private")
}
