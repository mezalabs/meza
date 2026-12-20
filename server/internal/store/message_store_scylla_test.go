package store

import (
	"context"
	"os"
	"testing"
	"time"

	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/internal/database"
	"github.com/mezalabs/meza/internal/models"
)

// newScyllaMessageStore connects to the Scylla named by
// MEZA_TEST_SCYLLA_HOSTS, which must have the migrations applied. Run it
// against a worktree's stack with:
//
//	cd server && MEZA_TEST_SCYLLA_HOSTS=127.0.0.1:$MEZA_SCYLLA_PORT \
//	  go test -count=1 ./internal/store/ -run Scylla
func newScyllaMessageStore(t *testing.T) *MessageStore {
	t.Helper()
	hosts := os.Getenv("MEZA_TEST_SCYLLA_HOSTS")
	if hosts == "" {
		t.Skip("MEZA_TEST_SCYLLA_HOSTS not set; skipping Scylla store test")
	}
	session, err := database.NewScyllaSession(hosts, "meza")
	if err != nil {
		t.Fatalf("NewScyllaSession: %v", err)
	}
	t.Cleanup(session.Close)
	return NewMessageStore(session)
}

// A deleted message stays as a row but is never sent to a client, so it can't
// be read. Counting it left a channel unread however often it was opened, with
// whatever came before it (here a join message) as the last message on screen.
func TestScyllaCountMessagesAfterSkipsDeleted(t *testing.T) {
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
		got, err := s.CountMessagesAfter(ctx, channelID, after)
		if err != nil {
			t.Fatalf("CountMessagesAfter: %v", err)
		}
		if got != want {
			t.Errorf("unread = %d, want %d", got, want)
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
