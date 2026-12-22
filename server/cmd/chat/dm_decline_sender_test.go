package main

import (
	"context"
	"testing"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/testutil"
)

// A declined message request must look pending to its sender: "sender
// shouldn't know" (DeclineMessageRequest). CreateOrGetDMChannel hands the
// sender the channel with dm_status "declined".
func TestDeclinedMessageRequestLooksPendingToSender(t *testing.T) {
	env := setupDMTestServer(t)
	alice, bob := models.NewID(), models.NewID()
	env.authStore.addUser(&models.User{ID: alice, Username: "alice", DMPrivacy: "anyone"})
	env.authStore.addUser(&models.User{ID: bob, Username: "bob", DMPrivacy: "message_requests"})

	ctx := context.Background()
	first, err := env.client.CreateOrGetDMChannel(ctx, testutil.AuthedRequest(t, alice, &v1.CreateOrGetDMChannelRequest{RecipientId: bob}))
	if err != nil {
		t.Fatalf("CreateOrGetDMChannel: %v", err)
	}
	if got := first.Msg.DmChannel.Channel.GetDmStatus(); got != "pending" {
		t.Fatalf("setup: dm_status = %q, want pending", got)
	}

	// Bob declines (what DeclineMessageRequest writes).
	env.chatStore.dmMu.Lock()
	for _, ch := range env.chatStore.dmChannels {
		ch.DMStatus = "declined"
	}
	env.chatStore.dmMu.Unlock()

	again, err := env.client.CreateOrGetDMChannel(ctx, testutil.AuthedRequest(t, alice, &v1.CreateOrGetDMChannelRequest{RecipientId: bob}))
	if err != nil {
		t.Fatalf("CreateOrGetDMChannel again: %v", err)
	}
	if got := again.Msg.DmChannel.Channel.GetDmStatus(); got != "pending" {
		t.Errorf("sender sees dm_status = %q, want pending: the decline is revealed to them", got)
	}
}
