package main

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/testutil"
)

func (m *mockMessageStore) count(channelID string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.messages[channelID])
}

// ageClaim makes a send nonce's claim look abandoned long ago.
func (m *mockMessageStore) ageClaim(t *testing.T, author, nonce string) models.SendNonce {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	key := [2]string{author, nonce}
	held, ok := m.nonces[key]
	if !ok {
		t.Fatalf("no claim on nonce %q", nonce)
	}
	held.ClaimedAt = held.ClaimedAt.Add(-time.Hour)
	m.nonces[key] = held
	return held
}

// sendAs sends req as user, with content when it has none.
func sendAs(t *testing.T, client mezav1connect.ChatServiceClient, user string, req *v1.SendMessageRequest) (*v1.SendMessageResponse, error) {
	t.Helper()
	if req.EncryptedContent == nil {
		req.EncryptedContent = []byte("hi")
	}
	resp, err := client.SendMessage(context.Background(), testutil.AuthedRequest(t, user, req))
	if err != nil {
		return nil, err
	}
	return resp.Msg, nil
}

// Concurrent sends of one message, with its uploads and nonce, post it once,
// and every caller hears it was sent, with the same message.
func TestSendMessageConcurrentNoncePostsOnce(t *testing.T) {
	client, _, messageStore, _, userID, channelID, attachmentIDs := setupAttachmentTest(t, 2)

	const senders = 8
	resps := make([]*v1.SendMessageResponse, senders)
	errs := make([]error, senders)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range senders {
		wg.Go(func() {
			<-start
			resps[i], errs[i] = sendAs(t, client, userID, &v1.SendMessageRequest{
				ChannelId: channelID,
				// Each attempt encrypts afresh, so its ciphertext differs.
				EncryptedContent: []byte{byte(i)},
				AttachmentIds:    attachmentIDs,
				Nonce:            "same-send",
			})
		})
	}
	close(start)
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("sender %d: %v", i, err)
		}
		if resps[i].MessageId != resps[0].MessageId {
			t.Errorf("sender %d got message %s, sender 0 got %s", i, resps[i].MessageId, resps[0].MessageId)
		}
		if !resps[i].Idempotent {
			t.Errorf("sender %d: idempotent = false", i)
		}
	}
	if n := messageStore.count(channelID); n != 1 {
		t.Errorf("stored %d messages, want 1", n)
	}
}

// A retry after a lost response finds its uploads linked and its reply maybe
// gone; it is still the same send, answered with the same message.
func TestSendMessageRetryWithNonceReturnsFirstMessage(t *testing.T) {
	client, _, messageStore, _, userID, channelID, attachmentIDs := setupAttachmentTest(t, 1)
	var got []*v1.SendMessageResponse
	for _, content := range []string{"first attempt", "second attempt"} {
		resp, err := sendAs(t, client, userID, &v1.SendMessageRequest{
			ChannelId: channelID, EncryptedContent: []byte(content),
			AttachmentIds: attachmentIDs, Nonce: "retried",
		})
		if err != nil {
			t.Fatalf("SendMessage: %v", err)
		}
		got = append(got, resp)
	}
	first, again := got[0], got[1]
	if again.MessageId != first.MessageId {
		t.Errorf("retry got message %s, want %s", again.MessageId, first.MessageId)
	}
	if !again.CreatedAt.AsTime().Equal(first.CreatedAt.AsTime()) {
		t.Errorf("retry created_at = %v, want %v", again.CreatedAt.AsTime(), first.CreatedAt.AsTime())
	}
	if !first.Idempotent || !again.Idempotent {
		t.Error("a send with a nonce should say it is idempotent")
	}
	if n := messageStore.count(channelID); n != 1 {
		t.Errorf("stored %d messages, want 1", n)
	}
}

// Nonces belong to their sender: another member using the same one posts
// their own message.
func TestSendMessageNonceIsPerSender(t *testing.T) {
	client, chatStore, messageStore, _, userID, channelID, _ := setupAttachmentTest(t, 0)
	ch, err := chatStore.GetChannel(context.Background(), channelID)
	if err != nil {
		t.Fatalf("GetChannel: %v", err)
	}
	other := models.NewID()
	if err := chatStore.AddMember(context.Background(), other, ch.ServerID); err != nil {
		t.Fatalf("AddMember: %v", err)
	}
	ids := map[string]bool{}
	for _, sender := range []string{userID, other} {
		resp, err := sendAs(t, client, sender, &v1.SendMessageRequest{ChannelId: channelID, Nonce: "shared"})
		if err != nil {
			t.Fatalf("SendMessage as %s: %v", sender, err)
		}
		ids[resp.MessageId] = true
	}
	if len(ids) != 2 || messageStore.count(channelID) != 2 {
		t.Errorf("two senders with one nonce: %d message IDs, %d stored; want 2 each", len(ids), messageStore.count(channelID))
	}
}

// The same nonce in another channel is a client bug, not a retry: it must not
// read as sent.
func TestSendMessageNonceInAnotherChannel(t *testing.T) {
	client, chatStore, _, _, userID, channelID, _ := setupAttachmentTest(t, 0)
	ch, err := chatStore.GetChannel(context.Background(), channelID)
	if err != nil {
		t.Fatalf("GetChannel: %v", err)
	}
	second, err := client.CreateChannel(context.Background(), testutil.AuthedRequest(t, userID, &v1.CreateChannelRequest{
		ServerId: ch.ServerID, Name: "second",
	}))
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	if _, err := sendAs(t, client, userID, &v1.SendMessageRequest{ChannelId: channelID, Nonce: "reused"}); err != nil {
		t.Fatalf("first send: %v", err)
	}
	_, err = sendAs(t, client, userID, &v1.SendMessageRequest{ChannelId: second.Msg.Channel.Id, Nonce: "reused"})
	if connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Errorf("nonce reused in another channel: err = %v, want InvalidArgument", err)
	}
}

// A send refused before storing anything gives its nonce up, so sending again
// works at once.
func TestSendMessageFailedSendReleasesNonce(t *testing.T) {
	client, _, messageStore, _, userID, channelID, _ := setupAttachmentTest(t, 0)
	missing := models.NewID()
	_, err := sendAs(t, client, userID, &v1.SendMessageRequest{ChannelId: channelID, Nonce: "n", ReplyToId: &missing})
	if connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("reply to a missing message: err = %v, want InvalidArgument", err)
	}
	start := time.Now()
	if _, err := sendAs(t, client, userID, &v1.SendMessageRequest{ChannelId: channelID, Nonce: "n"}); err != nil {
		t.Fatalf("sending again: %v", err)
	}
	if waited := time.Since(start); waited > time.Second {
		t.Errorf("sending again waited %v on a released nonce", waited)
	}
	if n := messageStore.count(channelID); n != 1 {
		t.Errorf("stored %d messages, want 1", n)
	}
}

// A claim whose send died before storing its message is taken over, under
// the same message ID, so the dead send can never add a second one.
func TestSendMessageTakesOverStaleNonce(t *testing.T) {
	client, _, messageStore, _, userID, channelID, _ := setupAttachmentTest(t, 0)
	orphan := models.NewID()
	if _, ok, _ := messageStore.ClaimSendNonce(context.Background(), &models.SendNonce{
		AuthorID: userID, Nonce: "orphaned", ChannelID: channelID, MessageID: orphan,
		ClaimedAt: time.Now().Add(-time.Hour),
	}); !ok {
		t.Fatal("seeding the claim failed")
	}
	resp, err := sendAs(t, client, userID, &v1.SendMessageRequest{ChannelId: channelID, Nonce: "orphaned"})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	if resp.MessageId != orphan {
		t.Errorf("message id = %s, want the claim's %s", resp.MessageId, orphan)
	}
}

// An insert that reports failure may have been stored all the same, so its
// claim is kept: the repeat that takes it over stores the same row, never a
// second message.
func TestSendMessageFailedInsertKeepsNonce(t *testing.T) {
	client, _, messageStore, _, userID, channelID, _ := setupAttachmentTest(t, 0)
	req := func() *v1.SendMessageRequest {
		return &v1.SendMessageRequest{ChannelId: channelID, Nonce: "timed-out"}
	}
	messageStore.failInsert = errors.New("write timeout")
	if _, err := sendAs(t, client, userID, req()); connect.CodeOf(err) != connect.CodeInternal {
		t.Fatalf("first send: err = %v, want Internal", err)
	}
	messageStore.failInsert = nil
	held := messageStore.ageClaim(t, userID, "timed-out")

	resp, err := sendAs(t, client, userID, req())
	if err != nil {
		t.Fatalf("repeat: %v", err)
	}
	if resp.MessageId != held.MessageID {
		t.Errorf("repeat stored %s, want the first attempt's %s", resp.MessageId, held.MessageID)
	}
	if n := messageStore.count(channelID); n != 1 {
		t.Errorf("stored %d messages, want 1", n)
	}
}

func TestSendMessageRejectsLongNonce(t *testing.T) {
	client, _, _, _, userID, channelID, _ := setupAttachmentTest(t, 0)
	_, err := sendAs(t, client, userID, &v1.SendMessageRequest{
		ChannelId: channelID, Nonce: strings.Repeat("n", maxNonceLen+1),
	})
	if connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Errorf("err = %v, want InvalidArgument", err)
	}
}

// Old clients send no nonce, and keep the old behaviour.
func TestSendMessageWithoutNonceIsNotIdempotent(t *testing.T) {
	client, _, messageStore, _, userID, channelID, _ := setupAttachmentTest(t, 0)
	for range 2 {
		resp, err := sendAs(t, client, userID, &v1.SendMessageRequest{ChannelId: channelID})
		if err != nil {
			t.Fatalf("SendMessage: %v", err)
		}
		if resp.Idempotent {
			t.Error("a send without a nonce said it is idempotent")
		}
	}
	if n := messageStore.count(channelID); n != 2 {
		t.Errorf("stored %d messages, want 2", n)
	}
}

// A send so slow that a repeat took its claim over and stored the message
// leaves announcing it to the repeat: no second event or reply index entry.
func TestSendMessageTakenOverSkipsAnnouncing(t *testing.T) {
	client, _, messageStore, _, userID, channelID, _ := setupAttachmentTest(t, 0)
	parent, err := sendAs(t, client, userID, &v1.SendMessageRequest{ChannelId: channelID})
	if err != nil {
		t.Fatal(err)
	}
	// Every send counts as slow.
	defer func(d time.Duration) { nonceStaleAfter = d }(nonceStaleAfter)
	nonceStaleAfter = 0
	replies := func() int {
		replyIndex.mu.Lock()
		defer replyIndex.mu.Unlock()
		return len(replyIndex.entries[channelID+":"+parent.MessageId])
	}

	// Not taken over: announced as usual.
	if _, err := sendAs(t, client, userID, &v1.SendMessageRequest{ChannelId: channelID, Nonce: "slow", ReplyToId: &parent.MessageId}); err != nil {
		t.Fatal(err)
	}
	if n := replies(); n != 1 {
		t.Fatalf("reply index has %d entries, want 1", n)
	}

	// Taken over while it stored its message, by a repeat that stored it
	// (stored) or hasn't yet and may fail.
	takeOver := func(nonce string, stored bool) {
		messageStore.onInsert = func(*models.Message) {
			messageStore.mu.Lock()
			defer messageStore.mu.Unlock()
			key := [2]string{userID, nonce}
			held := messageStore.nonces[key]
			held.ClaimedAt = held.ClaimedAt.Add(time.Second)
			if stored {
				held.CreatedAt = time.Now()
			}
			messageStore.nonces[key] = held
		}
	}
	takeOver("unstored", false)
	if _, err := sendAs(t, client, userID, &v1.SendMessageRequest{ChannelId: channelID, Nonce: "unstored", ReplyToId: &parent.MessageId}); err != nil {
		t.Fatal(err)
	}
	if n := replies(); n != 2 {
		t.Fatalf("taken over, not yet stored: reply index has %d entries, want 2", n)
	}
	takeOver("stored", true)
	resp, err := sendAs(t, client, userID, &v1.SendMessageRequest{ChannelId: channelID, Nonce: "stored", ReplyToId: &parent.MessageId})
	if err != nil {
		t.Fatal(err)
	}
	if !resp.Idempotent {
		t.Error("response not idempotent")
	}
	if n := replies(); n != 2 {
		t.Errorf("taken over and stored: reply index has %d entries, want 2", n)
	}
}
