package main

import (
	"context"
	"testing"

	"connectrpc.com/connect"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/testutil"
)

func ackFor(t *testing.T, env *idorTestEnv, userID, channelID, messageID string) *v1.ReadState {
	t.Helper()
	res, err := env.client.AckMessage(context.Background(), testutil.AuthedRequest(t, userID, &v1.AckMessageRequest{
		ChannelId: channelID,
		MessageId: messageID,
	}))
	if err != nil {
		t.Fatalf("AckMessage(%q): %v", messageID, err)
	}
	return res.Msg.ReadState
}

// An older acknowledgement (another device, or one answered late) must not
// announce the channel as unread again.
func TestAckMessage_OlderMessageReportsStoredMarker(t *testing.T) {
	env := setupIDORTestServer(t)
	ownerID := models.NewID()
	_, channelID := createServerWithMember(t, env, ownerID)
	for _, id := range []string{"01", "02"} {
		env.messageStore.InsertMessage(context.Background(), &models.Message{ChannelID: channelID, MessageID: id})
	}

	ackFor(t, env, ownerID, channelID, "02")
	rs := ackFor(t, env, ownerID, channelID, "01")
	if rs.LastReadMessageId != "02" || rs.UnreadCount != 0 {
		t.Errorf("read state = %q with %d unread, want 02 with 0", rs.LastReadMessageId, rs.UnreadCount)
	}
}

func TestAckMessage_WithoutMessageReadsEverything(t *testing.T) {
	env := setupIDORTestServer(t)
	ownerID := models.NewID()
	_, channelID := createServerWithMember(t, env, ownerID)

	// Nothing in the channel: nothing to read, and nothing to store.
	if rs := ackFor(t, env, ownerID, channelID, ""); rs.LastReadMessageId != "" || rs.UnreadCount != 0 {
		t.Errorf("empty channel: read state = %+v", rs)
	}

	env.messageStore.InsertMessage(context.Background(), &models.Message{ChannelID: channelID, MessageID: "01"})
	env.messageStore.InsertMessage(context.Background(), &models.Message{
		ChannelID: channelID, MessageID: "02", Type: uint32(v1.MessageType_MESSAGE_TYPE_MEMBER_JOIN),
	})
	rs := ackFor(t, env, ownerID, channelID, "")
	if rs.LastReadMessageId != "02" || rs.UnreadCount != 0 {
		t.Errorf("read state = %q with %d unread, want 02 with 0", rs.LastReadMessageId, rs.UnreadCount)
	}
}

// The answer names the channel's newest message, so it takes access to the
// channel and not just to its server.
func TestAckMessage_PrivateChannelNeedsAccess(t *testing.T) {
	env := setupIDORTestServer(t)
	ctx := context.Background()
	ownerID, memberID := models.NewID(), models.NewID()
	serverID, _ := createServerWithMember(t, env, ownerID)
	env.chatStore.AddMember(ctx, memberID, serverID)
	private, err := env.chatStore.CreateChannel(ctx, serverID, "private", 1, true, "")
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	_, err = env.client.AckMessage(ctx, testutil.AuthedRequest(t, memberID, &v1.AckMessageRequest{ChannelId: private.ID}))
	if connect.CodeOf(err) != connect.CodePermissionDenied {
		t.Errorf("code = %v, want PermissionDenied", connect.CodeOf(err))
	}
}
