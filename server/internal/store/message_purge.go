package store

import (
	"context"
	"fmt"
	"slices"

	"github.com/gocql/gocql"

	"github.com/mezalabs/meza/internal/models"
)

// The ChannelMessagePurger side of MessageStore: deleting a deleted
// channel's partitions. Each delete is one tombstone for all it covers
// where it can be: a partition tombstone for a whole partition, a range
// tombstone for each run of messages between two kept ones. Row tombstones
// are only for messages let go one by one after being kept as evidence.

// purgeBatchSize caps the statements in one batch. Every batch here is
// within one partition, so it is applied as a single mutation.
const purgeBatchSize = 100

func (s *MessageStore) ScanChannelMessages(_ context.Context, channelID, before string, limit int) ([]models.MessageRef, error) {
	cql := `SELECT message_id, reply_to_id FROM messages WHERE channel_id = ? LIMIT ?`
	args := []any{channelID, limit}
	if before != "" {
		cql = `SELECT message_id, reply_to_id FROM messages WHERE channel_id = ? AND message_id < ? LIMIT ?`
		args = []any{channelID, before, limit}
	}
	iter := s.session.Query(cql, args...).Iter()
	var refs []models.MessageRef
	var ref models.MessageRef
	for iter.Scan(&ref.MessageID, &ref.ReplyToID) {
		refs = append(refs, ref)
		ref = models.MessageRef{}
	}
	if err := iter.Close(); err != nil {
		return nil, fmt.Errorf("scan channel messages: %w", err)
	}
	return refs, nil
}

func (s *MessageStore) DeleteReplyPartitions(ctx context.Context, channelID string, replyToIDs []string) error {
	// Each is its own partition, so no batch.
	for _, id := range replyToIDs {
		if err := s.session.Query(
			`DELETE FROM message_replies WHERE channel_id = ? AND reply_to_id = ?`, channelID, id,
		).WithContext(ctx).Exec(); err != nil {
			return fmt.Errorf("delete reply partition: %w", err)
		}
	}
	return nil
}

func (s *MessageStore) DeleteChannelMessagesExcept(ctx context.Context, channelID string, keep []string) error {
	if len(keep) == 0 {
		if err := s.session.Query(`DELETE FROM messages WHERE channel_id = ?`, channelID).WithContext(ctx).Exec(); err != nil {
			return fmt.Errorf("delete channel messages: %w", err)
		}
		return nil
	}
	// The runs before, between and after the kept messages. A range never
	// includes its bounds, so the kept rows are untouched, including any a
	// read at this consistency wouldn't have seen.
	keep = slices.Clone(keep)
	slices.Sort(keep)
	keep = slices.Compact(keep)
	type stmt struct {
		cql  string
		args []any
	}
	stmts := []stmt{{`DELETE FROM messages WHERE channel_id = ? AND message_id < ?`, []any{channelID, keep[0]}}}
	for i := 1; i < len(keep); i++ {
		stmts = append(stmts, stmt{`DELETE FROM messages WHERE channel_id = ? AND message_id > ? AND message_id < ?`, []any{channelID, keep[i-1], keep[i]}})
	}
	stmts = append(stmts, stmt{`DELETE FROM messages WHERE channel_id = ? AND message_id > ?`, []any{channelID, keep[len(keep)-1]}})

	for chunk := range slices.Chunk(stmts, purgeBatchSize) {
		batch := s.session.NewBatch(gocql.UnloggedBatch).WithContext(ctx)
		for _, st := range chunk {
			batch.Query(st.cql, st.args...)
		}
		if err := s.session.ExecuteBatch(batch); err != nil {
			return fmt.Errorf("delete channel message ranges: %w", err)
		}
	}
	return nil
}

func (s *MessageStore) DeleteMessageRows(ctx context.Context, channelID string, messageIDs []string) error {
	for chunk := range slices.Chunk(messageIDs, purgeBatchSize) {
		batch := s.session.NewBatch(gocql.UnloggedBatch).WithContext(ctx)
		for _, id := range chunk {
			batch.Query(`DELETE FROM messages WHERE channel_id = ? AND message_id = ?`, channelID, id)
		}
		if err := s.session.ExecuteBatch(batch); err != nil {
			return fmt.Errorf("delete message rows: %w", err)
		}
	}
	return nil
}
