package store

import (
	"context"
	"fmt"
	"reflect"
	"sync"
	"testing"
	"time"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/testutil"
)

// newScyllaMessageStore is a MessageStore on testutil.NewScylla.
func newScyllaMessageStore(t *testing.T) *MessageStore {
	t.Helper()
	return NewMessageStore(testutil.NewScylla(t))
}

// A deleted message stays as a row but is never sent to a client, so it can't
// be read. Counting it left a channel unread however often it was opened, with
// whatever came before it (here a join message) as the last message on screen.
func TestScyllaUnreadAfterSkipsDeleted(t *testing.T) {
	s := newScyllaMessageStore(t)
	ctx := context.Background()
	channelID := models.NewID()

	insert := func(msgType v1.MessageType) string {
		t.Helper()
		// IDs sort by millisecond, and this test depends on their order.
		time.Sleep(2 * time.Millisecond)
		id := models.NewID()
		if err := s.InsertMessage(ctx, &models.Message{
			ChannelID: channelID, MessageID: id, AuthorID: models.NewID(),
			EncryptedContent: []byte("x"), Type: uint32(msgType), CreatedAt: time.Now(),
		}); err != nil {
			t.Fatalf("InsertMessage: %v", err)
		}
		return id
	}
	expect := func(after string, want int32) {
		t.Helper()
		got, err := s.UnreadAfter(ctx, channelID, after, "reader")
		if err != nil {
			t.Fatalf("UnreadAfter: %v", err)
		}
		if got.Count != want {
			t.Errorf("unread = %d, want %d", got.Count, want)
		}
	}

	first := insert(v1.MessageType_MESSAGE_TYPE_DEFAULT)
	join := insert(v1.MessageType_MESSAGE_TYPE_MEMBER_JOIN)
	one := insert(v1.MessageType_MESSAGE_TYPE_DEFAULT)
	two := insert(v1.MessageType_MESSAGE_TYPE_DEFAULT)
	expect(first, 2)
	expect(join, 2)

	if err := s.DeleteMessage(ctx, channelID, one); err != nil {
		t.Fatalf("DeleteMessage: %v", err)
	}
	expect(join, 1)
	if err := s.BulkDeleteMessages(ctx, channelID, []string{two}); err != nil {
		t.Fatalf("BulkDeleteMessages: %v", err)
	}

	visible, _, err := s.GetMessages(ctx, channelID, GetMessagesOpts{})
	if err != nil {
		t.Fatalf("GetMessages: %v", err)
	}
	if len(visible) == 0 || visible[len(visible)-1].MessageID != join {
		t.Fatalf("last visible message isn't the join message: %+v", visible)
	}
	expect(join, 0)
}

// Mentions come from the same rows as the count, and the newest rows win when
// there are more than one read covers.
func TestScyllaUnreadAfterMentions(t *testing.T) {
	s := newScyllaMessageStore(t)
	ctx := context.Background()
	channelID := models.NewID()
	insert := func(i int, msg models.Message) {
		t.Helper()
		msg.ChannelID, msg.MessageID, msg.CreatedAt = channelID, fmt.Sprintf("%05d", i), time.Now()
		if msg.AuthorID == "" {
			msg.AuthorID = "other"
		}
		if err := s.InsertMessage(ctx, &msg); err != nil {
			t.Fatalf("InsertMessage: %v", err)
		}
	}
	insert(1, models.Message{MentionedUserIDs: []string{"reader"}})
	insert(2, models.Message{MentionedUserIDs: []string{"someone", "reader"}})
	insert(3, models.Message{MentionEveryone: true, MentionedRoleIDs: []string{"mods"}})
	insert(4, models.Message{MentionedRoleIDs: []string{"artists"}})
	insert(5, models.Message{MentionedUserIDs: []string{"someone"}})
	insert(6, models.Message{AuthorID: "reader", MentionEveryone: true})
	insert(7, models.Message{MentionedUserIDs: []string{"reader"}})
	if err := s.DeleteMessage(ctx, channelID, "00007"); err != nil {
		t.Fatalf("DeleteMessage: %v", err)
	}

	got, err := s.UnreadAfter(ctx, channelID, "00001", "reader")
	if err != nil {
		t.Fatalf("UnreadAfter: %v", err)
	}
	want := models.Unread{Count: 4, Mentions: []models.UnreadMention{
		{RoleIDs: []string{"artists"}},
		{Everyone: true, RoleIDs: []string{"mods"}},
		{Direct: true},
	}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("unread = %+v, want %+v", got, want)
	}

	for i := 10; i < 10+unreadLimit; i++ {
		insert(i, models.Message{})
	}
	insert(5000, models.Message{MentionedUserIDs: []string{"reader"}})
	got, err = s.UnreadAfter(ctx, channelID, "", "reader")
	if err != nil {
		t.Fatalf("UnreadAfter: %v", err)
	}
	if got.Count != unreadLimit || len(got.Mentions) != 1 || !got.Mentions[0].Direct {
		t.Errorf("unread = %d with mentions %+v, want %d with the newest", got.Count, got.Mentions, unreadLimit)
	}
}

func TestScyllaLatestMessageID(t *testing.T) {
	s := newScyllaMessageStore(t)
	ctx := context.Background()
	channelID := models.NewID()

	if got, err := s.LatestMessageID(ctx, channelID); err != nil || got != "" {
		t.Fatalf("empty channel: LatestMessageID = %q, %v", got, err)
	}
	for _, id := range []string{"02", "03", "01"} {
		if err := s.InsertMessage(ctx, &models.Message{ChannelID: channelID, MessageID: id, CreatedAt: time.Now()}); err != nil {
			t.Fatalf("InsertMessage: %v", err)
		}
	}
	if got, err := s.LatestMessageID(ctx, channelID); err != nil || got != "03" {
		t.Errorf("LatestMessageID = %q, %v, want 03", got, err)
	}
}

// Concurrent claims on one nonce agree on a single winner, whose claim every
// loser is handed back; a takeover and a release only act on the current claim.
func TestScyllaSendNonceClaims(t *testing.T) {
	s := newScyllaMessageStore(t)
	ctx := context.Background()
	author, nonce, channelID := models.NewID(), models.NewID(), models.NewID()
	fresh := func() *models.SendNonce {
		return &models.SendNonce{
			AuthorID: author, Nonce: nonce, ChannelID: channelID,
			MessageID: models.NewID(), ClaimedAt: time.Now(),
		}
	}

	const claimants = 8
	results := make([]struct {
		id      string
		held    *models.SendNonce
		claimed bool
		err     error
	}, claimants)
	var wg sync.WaitGroup
	for i := range results {
		r := &results[i]
		claim := fresh()
		r.id = claim.MessageID
		wg.Go(func() { r.held, r.claimed, r.err = s.ClaimSendNonce(ctx, claim) })
	}
	wg.Wait()

	winner, wins := "", 0
	var held *models.SendNonce
	for i, r := range results {
		if r.err != nil {
			t.Fatalf("claim %d: %v", i, r.err)
		}
		if r.claimed {
			winner, wins = r.id, wins+1
		} else {
			held = r.held
		}
	}
	if wins != 1 {
		t.Fatalf("%d claims won, want 1", wins)
	}
	for i, r := range results {
		if !r.claimed && (r.held.MessageID != winner || r.held.ChannelID != channelID) {
			t.Errorf("loser %d was handed %+v, want message %s", i, r.held, winner)
		}
	}

	// A takeover from a claim that no longer holds fails; from the current one
	// it keeps the message ID.
	stale := *held
	stale.ClaimedAt = held.ClaimedAt.Add(-time.Hour)
	if ok, err := s.TakeOverSendNonce(ctx, &stale, time.Now()); err != nil || ok {
		t.Fatalf("take over from an outdated claim: ok=%v err=%v, want false", ok, err)
	}
	later := time.Now().Add(time.Second).Truncate(time.Millisecond)
	if ok, err := s.TakeOverSendNonce(ctx, held, later); err != nil || !ok {
		t.Fatalf("take over: ok=%v err=%v, want true", ok, err)
	}

	// The superseded claim's release leaves the takeover in place.
	if err := s.ReleaseSendNonce(ctx, held); err != nil {
		t.Fatalf("release: %v", err)
	}
	again, claimed, err := s.ClaimSendNonce(ctx, fresh())
	if err != nil || claimed || again.MessageID != winner || !again.ClaimedAt.Equal(later) {
		t.Fatalf("after a stale release: %+v claimed=%v err=%v, want the takeover on %s", again, claimed, err, winner)
	}

	// Marked stored, a claim says so, with when its message was created.
	created := time.Now().Truncate(time.Millisecond)
	if err := s.MarkSendNonceStored(ctx, again, created); err != nil {
		t.Fatalf("mark stored: %v", err)
	}
	marked, err := s.GetSendNonce(ctx, author, nonce)
	if err != nil || marked == nil || !marked.CreatedAt.Equal(created) || marked.MessageID != winner {
		t.Fatalf("after marking: %+v err=%v, want %s stored at %v", marked, err, winner, created)
	}

	// Its own release frees the nonce.
	if err := s.ReleaseSendNonce(ctx, again); err != nil {
		t.Fatalf("release: %v", err)
	}
	if gone, err := s.GetSendNonce(ctx, author, nonce); err != nil || gone != nil {
		t.Fatalf("read after release: %+v err=%v, want none", gone, err)
	}
	if _, claimed, err := s.ClaimSendNonce(ctx, fresh()); err != nil || !claimed {
		t.Fatalf("claim after release: claimed=%v err=%v, want true", claimed, err)
	}
}

// A send whose nonce was taken over can still store its message late. Its
// write loses to the takeover's, whole, and to a delete made since: the
// message stays deleted, and no cell of the first attempt comes back.
func TestScyllaLateRepeatOfSendLoses(t *testing.T) {
	s := newScyllaMessageStore(t)
	ctx := context.Background()
	channelID, messageID, replyTo := models.NewID(), models.NewID(), models.NewID()
	started := time.Now().Add(-time.Minute)
	attempt := func(at time.Time, content string, keyVersion uint32) *models.Message {
		return &models.Message{
			ChannelID: channelID, MessageID: messageID, AuthorID: "author",
			EncryptedContent: []byte(content), KeyVersion: keyVersion,
			ReplyToID: replyTo, CreatedAt: at,
		}
	}
	first := attempt(started, "first", 1)
	takeover := attempt(started.Add(30*time.Second), "takeover", 2)

	if err := s.InsertMessage(ctx, takeover); err != nil {
		t.Fatal(err)
	}
	if err := s.InsertReplyIndex(ctx, channelID, replyTo, messageID, "author", takeover.CreatedAt); err != nil {
		t.Fatal(err)
	}
	// The stalled first attempt lands now, before the delete.
	if err := s.InsertMessage(ctx, first); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetMessage(ctx, channelID, messageID)
	if err != nil {
		t.Fatal(err)
	}
	if string(got.EncryptedContent) != "takeover" || got.KeyVersion != 2 || !got.CreatedAt.Equal(takeover.CreatedAt.Truncate(time.Millisecond)) {
		t.Errorf("after the first attempt's late write: content %q, key version %d, created %v; want the takeover's",
			got.EncryptedContent, got.KeyVersion, got.CreatedAt)
	}

	if err := s.DeleteMessage(ctx, channelID, messageID); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteReplyIndex(ctx, channelID, replyTo, messageID); err != nil {
		t.Fatal(err)
	}
	// Either attempt landing after the delete changes nothing.
	for _, late := range []*models.Message{first, takeover} {
		if err := s.InsertMessage(ctx, late); err != nil {
			t.Fatal(err)
		}
		if err := s.InsertReplyIndex(ctx, channelID, replyTo, messageID, "author", late.CreatedAt); err != nil {
			t.Fatal(err)
		}
	}
	got, err = s.GetMessage(ctx, channelID, messageID)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Deleted || len(got.EncryptedContent) != 0 {
		t.Errorf("deleted message came back: deleted %v, content %q", got.Deleted, got.EncryptedContent)
	}
	if _, count, err := s.GetReplies(ctx, channelID, replyTo, 10); err != nil || count != 0 {
		t.Errorf("reply index after delete: %d entries, %v; want none", count, err)
	}
}
