package main

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/proto"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/subjects"
	"github.com/mezalabs/meza/internal/testutil"
)

// A voice channel's text chat takes its access from the voice channel in the
// database (store.TestVoiceTextAccess_*). Here: clients hear about the chat
// too, and nobody can change its members apart from the voice channel's.
func TestVoiceTextChatFollowsVoiceChannel(t *testing.T) {
	roles := newMockRoleStore()
	chat := newMockChatStore(roles)
	nc := testutil.StartTestNATS(t)
	svc := newTestChatService(chatServiceConfig{
		ChatStore:               chat,
		MessageStore:            newMockMessageStore(),
		RoleStore:               roles,
		PermissionOverrideStore: &mockPermissionOverrideStore{},
		NC:                      nc,
		PermCache:               permissions.NewCache(nil),
	})
	ownerID, targetID := models.NewID(), models.NewID()
	ctx := auth.ContextWithUserID(context.Background(), ownerID)
	srv, err := chat.CreateServer(ctx, "srv", ownerID, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	if err := chat.AddMember(ctx, targetID, srv.ID); err != nil {
		t.Fatal(err)
	}
	text := &models.Channel{ID: models.NewID(), ServerID: srv.ID, Name: "lounge", Type: 1}
	voice := &models.Channel{ID: models.NewID(), ServerID: srv.ID, Name: "lounge", Type: 2, VoiceTextChannelID: text.ID}
	chat.channels[text.ID], chat.channels[voice.ID] = text, voice

	sub, err := nc.SubscribeSync(subjects.ServerChannel(srv.ID))
	if err != nil {
		t.Fatal(err)
	}
	// channelsIn collects the channels the next n server channel events name.
	channelsIn := func(n int, id func(*v1.Event) string) map[string]bool {
		t.Helper()
		got := make(map[string]bool)
		for range n {
			msg, err := sub.NextMsg(2 * time.Second)
			if err != nil {
				t.Fatalf("event: %v (got %v)", err, got)
			}
			data, _, err := subjects.DecodeServerChannelEvent(msg.Data)
			if err != nil {
				t.Fatal(err)
			}
			var event v1.Event
			if err := proto.Unmarshal(data, &event); err != nil {
				t.Fatal(err)
			}
			got[id(&event)] = true
		}
		return got
	}

	// A request that only sets is_private.
	private := true
	if _, err := svc.UpdateChannel(ctx, connect.NewRequest(&v1.UpdateChannelRequest{ChannelId: voice.ID, IsPrivate: &private})); err != nil {
		t.Fatalf("UpdateChannel: %v", err)
	}
	got := channelsIn(2, func(e *v1.Event) string { return e.GetChannelUpdate().GetId() })
	if !got[text.ID] || !got[voice.ID] {
		t.Errorf("CHANNEL_UPDATE for %v, want the voice channel and its chat", got)
	}
	// Making it private keeps its owner in it, in both.
	got = channelsIn(2, func(e *v1.Event) string { return e.GetChannelMemberAdd().GetChannelId() })
	if !got[text.ID] || !got[voice.ID] {
		t.Errorf("CHANNEL_MEMBER_ADD for %v, want the voice channel and its chat", got)
	}

	if _, err := svc.AddChannelMember(ctx, connect.NewRequest(&v1.AddChannelMemberRequest{ChannelId: voice.ID, UserId: targetID})); err != nil {
		t.Fatalf("AddChannelMember: %v", err)
	}
	got = channelsIn(2, func(e *v1.Event) string { return e.GetChannelMemberAdd().GetChannelId() })
	if !got[text.ID] || !got[voice.ID] {
		t.Errorf("CHANNEL_MEMBER_ADD for %v, want the voice channel and its chat", got)
	}
	if _, err := svc.RemoveChannelMember(ctx, connect.NewRequest(&v1.RemoveChannelMemberRequest{ChannelId: voice.ID, UserId: targetID})); err != nil {
		t.Fatalf("RemoveChannelMember: %v", err)
	}
	got = channelsIn(2, func(e *v1.Event) string { return e.GetChannelMemberRemove().GetChannelId() })
	if !got[text.ID] || !got[voice.ID] {
		t.Errorf("CHANNEL_MEMBER_REMOVE for %v, want the voice channel and its chat", got)
	}

	_, err = svc.AddChannelMember(ctx, connect.NewRequest(&v1.AddChannelMemberRequest{ChannelId: text.ID, UserId: targetID}))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Errorf("adding a member to the chat itself: err = %v, want FailedPrecondition", err)
	}
	_, err = svc.RemoveChannelMember(ctx, connect.NewRequest(&v1.RemoveChannelMemberRequest{ChannelId: text.ID, UserId: ownerID}))
	if connect.CodeOf(err) != connect.CodeFailedPrecondition {
		t.Errorf("removing a member from the chat itself: err = %v, want FailedPrecondition", err)
	}
}
