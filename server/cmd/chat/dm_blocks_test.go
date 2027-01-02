package main

import (
	"context"
	"testing"
	"time"

	"connectrpc.com/connect"
	"github.com/nats-io/nats.go"
	"google.golang.org/protobuf/proto"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/store"
	"github.com/mezalabs/meza/internal/subjects"
)

// subscribe collects what is published on a subject from here on.
func (w *accessWorld) subscribe(subject string) *nats.Subscription {
	w.t.Helper()
	sub, err := w.svc.nc.SubscribeSync(subject)
	w.must("subscribe", err)
	w.t.Cleanup(func() { _ = sub.Unsubscribe() })
	return sub
}

// drain returns every message published so far on sub.
func (w *accessWorld) drain(sub *nats.Subscription) []*nats.Msg {
	w.t.Helper()
	w.must("flush", w.svc.nc.Flush())
	var got []*nats.Msg
	for {
		msg, err := sub.NextMsg(200 * time.Millisecond)
		if err != nil {
			return got
		}
		got = append(got, msg)
	}
}

// social adds the stores blocks and DMs need, which accessWorld leaves out.
func (w *accessWorld) social() *accessWorld {
	w.svc.friendStore = store.NewFriendStore(w.pool)
	w.svc.authStore = store.NewAuthStore(w.pool)
	return w
}

func (w *accessWorld) block(blocker, blocked string) {
	w.t.Helper()
	_, err := w.svc.BlockUser(w.as(blocker), connect.NewRequest(&v1.BlockUserRequest{UserId: w.users[blocked]}))
	w.must("BlockUser", err)
}

// Blocking tells the blocked user nothing, not even the DM it hides: both
// sides' gateways only reload. The blocker is told, as before.
func TestBlockUserTellsTheBlockedNothing(t *testing.T) {
	w := newAccessWorld(t).social()
	w.dm("member", "other", "active")
	toBlocked := w.subscribe(subjects.UserSubscription(w.users["other"]))
	toBlocker := w.subscribe(subjects.UserSubscription(w.users["member"]))

	w.block("member", "other")

	got := w.drain(toBlocked)
	if len(got) != 1 || len(got[0].Data) != 0 {
		t.Errorf("blocked user got %d messages, want one empty refresh signal", len(got))
		for _, m := range got {
			var e v1.Event
			_ = proto.Unmarshal(m.Data, &e)
			t.Logf("  %v", e.Type)
		}
	}
	var told, refreshed bool
	for _, m := range w.drain(toBlocker) {
		if len(m.Data) == 0 {
			refreshed = true
			continue
		}
		var e v1.Event
		w.must("unmarshal", proto.Unmarshal(m.Data, &e))
		told = told || e.Type == v1.EventType_EVENT_TYPE_USER_BLOCKED
	}
	if !told || !refreshed {
		t.Errorf("blocker: told = %v, refreshed = %v; want both", told, refreshed)
	}

	// Unblocking reloads both sides again.
	_, err := w.svc.UnblockUser(w.as("member"), connect.NewRequest(&v1.UnblockUserRequest{UserId: w.users["other"]}))
	w.must("UnblockUser", err)
	if got := w.drain(toBlocked); len(got) != 1 || len(got[0].Data) != 0 {
		t.Errorf("unblock: blocked user got %d messages, want one empty refresh signal", len(got))
	}
}

// A reaction in a DM across a block is refused either way, as messages are.
func TestAddReactionInBlockedDM(t *testing.T) {
	w := newAccessWorld(t).social()
	dm := w.dm("member", "other", "active")
	msg := w.post(dm, "member")
	w.block("member", "other")

	for _, user := range []string{"member", "other"} {
		_, err := w.svc.AddReaction(w.as(user), connect.NewRequest(&v1.AddReactionRequest{ChannelId: dm, MessageId: msg, Emoji: "👍"}))
		if got, want := outcome(err), outcome(errUnableToMessage); got != want {
			t.Errorf("%s reacts across a block = %s, want %s", user, got, want)
		}
	}
}

// A group DM can't put two users with a block between them together, whoever
// creates it or adds them, and the error doesn't say who blocked whom.
func TestGroupDMChecksBlocksBetweenAllParticipants(t *testing.T) {
	w := newAccessWorld(t).social()
	ctx := context.Background()
	if err := store.NewBlockStore(w.pool).BlockUser(ctx, w.users["member"], w.users["other"]); err != nil {
		t.Fatal(err)
	}

	_, err := w.svc.CreateGroupDMChannel(w.as("admin"), connect.NewRequest(&v1.CreateGroupDMChannelRequest{
		ParticipantIds: []string{w.users["member"], w.users["other"]},
	}))
	if got, want := outcome(err), outcome(errUnableToMessage); got != want {
		t.Errorf("CreateGroupDMChannel with a blocked pair = %s, want %s", got, want)
	}

	group, err := w.svc.CreateGroupDMChannel(w.as("admin"), connect.NewRequest(&v1.CreateGroupDMChannelRequest{
		ParticipantIds: []string{w.users["member"], w.users["moderator"]},
	}))
	w.must("CreateGroupDMChannel", err)
	_, err = w.svc.AddChannelMember(w.as("admin"), connect.NewRequest(&v1.AddChannelMemberRequest{
		ChannelId: group.Msg.DmChannel.Channel.Id, UserId: w.users["other"],
	}))
	if got, want := outcome(err), outcome(errUnableToMessage); got != want {
		t.Errorf("adding someone blocked by a participant = %s, want %s", got, want)
	}
}

// In a declined message request the sender's messages are stored and reach
// their own devices, never the channel: to the sender it is still pending.
func TestDeclinedRequestMessagesReachSenderOnly(t *testing.T) {
	w := newAccessWorld(t).social()
	dm := w.dm("member", "other", "declined")
	channel := w.subscribe(subjects.DeliverChannel(dm))
	own := w.subscribe(subjects.UserSubscription(w.users["member"]))

	sent, err := w.svc.SendMessage(w.as("member"), connect.NewRequest(&v1.SendMessageRequest{ChannelId: dm, EncryptedContent: []byte("hi")}))
	w.must("SendMessage", err)

	if got := w.drain(channel); len(got) != 0 {
		t.Errorf("declined DM: %d messages on the channel, want none", len(got))
	}
	var delivered bool
	for _, m := range w.drain(own) {
		var e v1.Event
		if proto.Unmarshal(m.Data, &e) == nil && e.GetMessageCreate().GetId() == sent.Msg.MessageId {
			delivered = true
		}
	}
	if !delivered {
		t.Error("declined DM: the message never reached the sender's own devices")
	}
}

// A deleted account's DMs stay, for the other side to read, but nobody can
// message, react to or reopen a DM with it.
func TestDMWithDeletedAccountIsClosed(t *testing.T) {
	w := newAccessWorld(t).social()
	ctx := context.Background()
	dm := w.dm("member", "other", "active")
	msg := w.post(dm, "other")
	w.exec(`INSERT INTO user_auth (user_id, auth_key_hash, salt, encrypted_key_bundle, key_bundle_iv) VALUES ($1, 'hash', 's', 'b', 'iv')`, w.users["other"])
	if _, err := store.NewAuthStore(w.pool).DeleteAccount(ctx, w.users["other"], "hash"); err != nil {
		t.Fatal(err)
	}

	_, err := w.svc.SendMessage(w.as("member"), connect.NewRequest(&v1.SendMessageRequest{ChannelId: dm, EncryptedContent: []byte("hi")}))
	if got, want := outcome(err), outcome(errUnableToMessage); got != want {
		t.Errorf("send = %s, want %s", got, want)
	}
	_, err = w.svc.AddReaction(w.as("member"), connect.NewRequest(&v1.AddReactionRequest{ChannelId: dm, MessageId: msg, Emoji: "👍"}))
	if got, want := outcome(err), outcome(errUnableToMessage); got != want {
		t.Errorf("react = %s, want %s", got, want)
	}
	_, err = w.svc.CreateOrGetDMChannel(w.as("stranger"), connect.NewRequest(&v1.CreateOrGetDMChannelRequest{RecipientId: w.users["other"]}))
	if got, want := outcome(err), outcome(errUnableToMessage); got != want {
		t.Errorf("new DM = %s, want %s", got, want)
	}
	// The history is still there to read.
	res, err := w.svc.GetMessages(w.as("member"), connect.NewRequest(&v1.GetMessagesRequest{ChannelId: dm}))
	w.must("GetMessages", err)
	if len(res.Msg.Messages) != 1 {
		t.Errorf("got %d messages, want the one they sent", len(res.Msg.Messages))
	}
}
