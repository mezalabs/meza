package store

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/gocql/gocql"
	"golang.org/x/sync/errgroup"

	"github.com/mezalabs/meza/internal/models"
)

var deletedContentSentinel = []byte{}

const (
	defaultMessageLimit = 50
	maxMessageLimit     = 100

	// maxDeletedRunScans bounds how many more pages GetMessages scans past
	// a page whose rows are all soft-deleted (see skipDeletedRuns).
	maxDeletedRunScans = 10

	messageColumns = `channel_id, message_id, author_id, encrypted_content, attachment_ids, reply_to_id, mentioned_user_ids, mentioned_role_ids, mention_everyone, created_at, edited_at, deleted, key_version, message_type`
)

// MessageStore implements MessageStorer using ScyllaDB.
type MessageStore struct {
	session *gocql.Session
}

// NewMessageStore creates a new MessageStore backed by a gocql.Session.
func NewMessageStore(session *gocql.Session) *MessageStore {
	return &MessageStore{session: session}
}

// InsertMessage writes the message at its CreatedAt, not the time of the
// write. A send whose nonce was taken over stores its message a second time
// under the same ID (see send_nonce.go), and the send it took over may still
// store it late. Each written at its own send's time, the late write loses to
// the takeover's, whole, and to every edit and delete made since, instead of
// bringing the message back as it was first sent.
func (s *MessageStore) InsertMessage(_ context.Context, msg *models.Message) error {
	return writtenAt(s.session.Query(
		`INSERT INTO messages (channel_id, message_id, author_id, encrypted_content, attachment_ids, reply_to_id, mentioned_user_ids, mentioned_role_ids, mention_everyone, created_at, deleted, key_version, message_type)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		msg.ChannelID, msg.MessageID, msg.AuthorID,
		msg.EncryptedContent, msg.AttachmentIDs,
		msg.ReplyToID, msg.MentionedUserIDs, msg.MentionedRoleIDs, msg.MentionEveryone,
		msg.CreatedAt, false, msg.KeyVersion, msg.Type,
	).Consistency(gocql.One), msg.CreatedAt).Exec()
}

// writtenAt gives q the write timestamp t, unless t is zero.
func writtenAt(q *gocql.Query, t time.Time) *gocql.Query {
	if t.IsZero() {
		return q
	}
	return q.WithTimestamp(t.UnixMicro())
}

// Every write to message_nonces is a lightweight transaction at SERIAL, so
// claims hold across datacenters, and none races a plain write's timestamp.
// Each commits at QUORUM, which GetSendNonce reads at. Rows expire with the
// table's default TTL; see its migration.

func (s *MessageStore) ClaimSendNonce(_ context.Context, claim *models.SendNonce) (*models.SendNonce, bool, error) {
	held := map[string]any{}
	applied, err := s.session.Query(
		`INSERT INTO message_nonces (author_id, nonce, channel_id, message_id, claimed_at)
		 VALUES (?, ?, ?, ?, ?) IF NOT EXISTS`,
		claim.AuthorID, claim.Nonce, claim.ChannelID, claim.MessageID, claim.ClaimedAt,
	).Consistency(gocql.Quorum).SerialConsistency(gocql.Serial).MapScanCAS(held)
	if err != nil {
		return nil, false, fmt.Errorf("claim send nonce: %w", err)
	}
	if applied {
		return claim, true, nil
	}
	found := &models.SendNonce{AuthorID: claim.AuthorID, Nonce: claim.Nonce}
	found.ChannelID, _ = held["channel_id"].(string)
	found.MessageID, _ = held["message_id"].(string)
	found.ClaimedAt, _ = held["claimed_at"].(time.Time)
	found.CreatedAt, _ = held["created_at"].(time.Time)
	return found, false, nil
}

func (s *MessageStore) GetSendNonce(_ context.Context, authorID, nonce string) (*models.SendNonce, error) {
	found := &models.SendNonce{AuthorID: authorID, Nonce: nonce}
	// At QUORUM, which sees every committed transaction on the row.
	err := s.session.Query(
		`SELECT channel_id, message_id, claimed_at, created_at FROM message_nonces
		 WHERE author_id = ? AND nonce = ?`,
		authorID, nonce,
	).Consistency(gocql.Quorum).Scan(&found.ChannelID, &found.MessageID, &found.ClaimedAt, &found.CreatedAt)
	if errors.Is(err, gocql.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("get send nonce: %w", err)
	}
	return found, nil
}

func (s *MessageStore) MarkSendNonceStored(_ context.Context, claim *models.SendNonce, createdAt time.Time) error {
	_, err := s.session.Query(
		`UPDATE message_nonces SET created_at = ?
		 WHERE author_id = ? AND nonce = ? IF message_id = ?`,
		createdAt, claim.AuthorID, claim.Nonce, claim.MessageID,
	).Consistency(gocql.Quorum).SerialConsistency(gocql.Serial).MapScanCAS(map[string]any{})
	if err != nil {
		return fmt.Errorf("mark send nonce stored: %w", err)
	}
	return nil
}

func (s *MessageStore) TakeOverSendNonce(_ context.Context, held *models.SendNonce, claimedAt time.Time) (bool, error) {
	// The claim's columns are written again, so none outlives the others.
	applied, err := s.session.Query(
		`UPDATE message_nonces SET channel_id = ?, message_id = ?, claimed_at = ?
		 WHERE author_id = ? AND nonce = ? IF claimed_at = ?`,
		held.ChannelID, held.MessageID, claimedAt,
		held.AuthorID, held.Nonce, held.ClaimedAt,
	).Consistency(gocql.Quorum).SerialConsistency(gocql.Serial).MapScanCAS(map[string]any{})
	if err != nil {
		return false, fmt.Errorf("take over send nonce: %w", err)
	}
	return applied, nil
}

func (s *MessageStore) ReleaseSendNonce(_ context.Context, claim *models.SendNonce) error {
	_, err := s.session.Query(
		`DELETE FROM message_nonces WHERE author_id = ? AND nonce = ? IF claimed_at = ?`,
		claim.AuthorID, claim.Nonce, claim.ClaimedAt,
	).Consistency(gocql.Quorum).SerialConsistency(gocql.Serial).MapScanCAS(map[string]any{})
	if err != nil {
		return fmt.Errorf("release send nonce: %w", err)
	}
	return nil
}

func (s *MessageStore) GetMessage(_ context.Context, channelID, messageID string) (*models.Message, error) {
	var msg models.Message
	err := s.session.Query(
		`SELECT channel_id, message_id, author_id, encrypted_content,
		        attachment_ids, reply_to_id, mentioned_user_ids, mentioned_role_ids, mention_everyone,
		        created_at, edited_at, deleted, key_version, message_type
		 FROM messages WHERE channel_id = ? AND message_id = ?`,
		channelID, messageID,
	).Consistency(gocql.One).Scan(
		&msg.ChannelID, &msg.MessageID, &msg.AuthorID,
		&msg.EncryptedContent, &msg.AttachmentIDs,
		&msg.ReplyToID, &msg.MentionedUserIDs, &msg.MentionedRoleIDs, &msg.MentionEveryone,
		&msg.CreatedAt, &msg.EditedAt, &msg.Deleted, &msg.KeyVersion, &msg.Type,
	)
	if err != nil {
		return nil, fmt.Errorf("query message: %w", err)
	}
	return &msg, nil
}

func (s *MessageStore) EditMessage(_ context.Context, channelID, messageID string, encryptedContent []byte, mentionedUserIDs, mentionedRoleIDs []string, mentionEveryone bool, editedAt time.Time, keyVersion uint32) error {
	// Note: editing mention metadata does NOT re-trigger notification evaluation.
	// The notification service only processes EVENT_TYPE_MESSAGE_CREATE events.
	return s.session.Query(
		`UPDATE messages SET encrypted_content = ?, mentioned_user_ids = ?, mentioned_role_ids = ?, mention_everyone = ?, edited_at = ?, key_version = ?
		 WHERE channel_id = ? AND message_id = ?`,
		encryptedContent, mentionedUserIDs, mentionedRoleIDs, mentionEveryone, editedAt, keyVersion, channelID, messageID,
	).Consistency(gocql.One).Exec()
}

func (s *MessageStore) DeleteMessage(_ context.Context, channelID, messageID string) error {
	return s.session.Query(
		`UPDATE messages SET deleted = true, encrypted_content = ?, attachment_ids = ?
		 WHERE channel_id = ? AND message_id = ?`,
		deletedContentSentinel, []string{}, channelID, messageID,
	).Consistency(gocql.One).Exec()
}

func (s *MessageStore) BulkDeleteMessages(_ context.Context, channelID string, messageIDs []string) error {
	if len(messageIDs) == 0 {
		return nil
	}

	batch := s.session.NewBatch(gocql.LoggedBatch)
	for _, id := range messageIDs {
		batch.Query(
			`UPDATE messages SET deleted = true, encrypted_content = ?
			 WHERE channel_id = ? AND message_id = ?`,
			deletedContentSentinel, channelID, id,
		)
	}
	return s.session.ExecuteBatch(batch)
}

func (s *MessageStore) GetMessages(ctx context.Context, channelID string, opts GetMessagesOpts) ([]*models.Message, bool, error) {
	limit := opts.Limit
	if limit <= 0 {
		limit = defaultMessageLimit
	}
	if limit > maxMessageLimit {
		limit = maxMessageLimit
	}

	var messages []*models.Message

	switch {
	case opts.Around != "":
		halfLimit := limit / 2
		if halfLimit < 1 {
			halfLimit = 1
		}

		var beforeMsgs, afterMsgs []*models.Message
		g, gctx := errgroup.WithContext(ctx)

		g.Go(func() error {
			// Messages <= target (native DESC order, includes target)
			msgs, err := s.scanMessages(gctx,
				`SELECT channel_id, message_id, author_id, encrypted_content, attachment_ids, reply_to_id, mentioned_user_ids, mentioned_role_ids, mention_everyone, created_at, edited_at, deleted, key_version, message_type
				 FROM messages WHERE channel_id = ? AND message_id <= ? LIMIT ?`,
				channelID, opts.Around, halfLimit+1,
			)
			if err != nil {
				return err
			}
			beforeMsgs = msgs
			return nil
		})

		g.Go(func() error {
			// Messages > target (reverse scan, ASC)
			msgs, err := s.scanMessages(gctx,
				`SELECT channel_id, message_id, author_id, encrypted_content, attachment_ids, reply_to_id, mentioned_user_ids, mentioned_role_ids, mention_everyone, created_at, edited_at, deleted, key_version, message_type
				 FROM messages WHERE channel_id = ? AND message_id > ? ORDER BY message_id ASC LIMIT ?`,
				channelID, opts.Around, halfLimit,
			)
			if err != nil {
				return err
			}
			afterMsgs = msgs
			return nil
		})

		if err := g.Wait(); err != nil {
			return nil, false, fmt.Errorf("around query: %w", err)
		}

		// beforeMsgs is in DESC order; reverse to ASC, then append afterMsgs (already ASC)
		slices.Reverse(beforeMsgs)
		messages = append(beforeMsgs, afterMsgs...)

	case opts.Before != "":
		msgs, err := s.scanOlder(ctx, channelID, opts.Before, limit)
		if err != nil {
			return nil, false, fmt.Errorf("query messages: %w", err)
		}
		// Native DESC → reverse to ASC (oldest first)
		slices.Reverse(msgs)
		messages = msgs

	case opts.After != "":
		scanNewer := func(after string) ([]*models.Message, error) {
			return s.scanMessages(ctx,
				`SELECT `+messageColumns+`
				 FROM messages WHERE channel_id = ? AND message_id > ? ORDER BY message_id ASC LIMIT ?`,
				channelID, after, limit,
			)
		}
		msgs, err := scanNewer(opts.After)
		if err == nil {
			msgs, err = skipDeletedRuns(msgs, limit, scanNewer)
		}
		if err != nil {
			return nil, false, fmt.Errorf("query messages: %w", err)
		}
		// Already ASC from query — no reversal needed
		messages = msgs

	default:
		msgs, err := s.scanOlder(ctx, channelID, "", limit)
		if err != nil {
			return nil, false, fmt.Errorf("query messages: %w", err)
		}
		// Native DESC → reverse to ASC (oldest first)
		slices.Reverse(msgs)
		messages = msgs
	}

	// Count total before filtering for has_more calculation
	totalFetched := len(messages)

	// Filter out soft-deleted messages in application code.
	// Do NOT use ALLOW FILTERING in CQL — it causes full partition scans.
	messages = slices.DeleteFunc(messages, func(m *models.Message) bool {
		return m.Deleted
	})

	// has_more: for around, means more messages exist before the window;
	// for before/default, means more messages exist (fetched == limit).
	hasMore := totalFetched >= limit

	return messages, hasMore, nil
}

// scanOlder scans up to limit rows before the message `before` (or the
// newest rows, for ""), newest first, past any run of soft-deleted rows.
func (s *MessageStore) scanOlder(ctx context.Context, channelID, before string, limit int) ([]*models.Message, error) {
	scan := func(before string) ([]*models.Message, error) {
		if before == "" {
			return s.scanMessages(ctx,
				`SELECT `+messageColumns+` FROM messages WHERE channel_id = ? LIMIT ?`,
				channelID, limit,
			)
		}
		return s.scanMessages(ctx,
			`SELECT `+messageColumns+` FROM messages WHERE channel_id = ? AND message_id < ? LIMIT ?`,
			channelID, before, limit,
		)
	}
	rows, err := scan(before)
	if err != nil {
		return nil, err
	}
	return skipDeletedRuns(rows, limit, scan)
}

// skipDeletedRuns scans on past full pages whose rows are all soft-deleted.
//
// Deleted rows are filtered out after the scan, so such a page would reach
// the client empty while has_more says there is more: it has no message
// to page from and would ask for the same page again, stopping at the gap
// a bulk delete leaves. rows are in scan order, and next scans the page
// after the given message id in the same direction. Gives up after
// maxDeletedRunScans pages, returning the last (still all-deleted) page.
func skipDeletedRuns(rows []*models.Message, limit int, next func(cursor string) ([]*models.Message, error)) ([]*models.Message, error) {
	for range maxDeletedRunScans {
		if len(rows) < limit || slices.ContainsFunc(rows, func(m *models.Message) bool { return !m.Deleted }) {
			return rows, nil
		}
		var err error
		if rows, err = next(rows[len(rows)-1].MessageID); err != nil {
			return nil, err
		}
	}
	return rows, nil
}

// scanMessages executes a CQL query and scans the results into a slice.
func (s *MessageStore) scanMessages(_ context.Context, cql string, args ...any) ([]*models.Message, error) {
	iter := s.session.Query(cql, args...).Consistency(gocql.One).Iter()
	var messages []*models.Message
	var msg models.Message
	for iter.Scan(
		&msg.ChannelID, &msg.MessageID, &msg.AuthorID,
		&msg.EncryptedContent, &msg.AttachmentIDs,
		&msg.ReplyToID, &msg.MentionedUserIDs, &msg.MentionedRoleIDs, &msg.MentionEveryone,
		&msg.CreatedAt, &msg.EditedAt, &msg.Deleted, &msg.KeyVersion, &msg.Type,
	) {
		m := msg
		messages = append(messages, &m)
		msg = models.Message{}
	}
	if err := iter.Close(); err != nil {
		return nil, err
	}
	return messages, nil
}

// LatestMessageID returns the ID of the newest row in a channel, deleted or
// not, or "" when the channel has none.
func (s *MessageStore) LatestMessageID(_ context.Context, channelID string) (string, error) {
	var id string
	err := s.session.Query(
		`SELECT message_id FROM meza.messages WHERE channel_id = ? LIMIT 1`,
		channelID,
	).Consistency(gocql.One).Scan(&id)
	if errors.Is(err, gocql.ErrNotFound) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("query latest message: %w", err)
	}
	return id, nil
}

// unreadLimit bounds how many rows UnreadAfter reads per channel. It takes the
// newest, so a fresh mention counts however much is unread before it.
const unreadLimit = 1000

// UnreadAfter reports what userID, who stopped reading at afterMessageID, has
// left to read. Only messages from others that a client can be sent count: a
// deleted one never reaches it, so nothing the reader does could clear it.
func (s *MessageStore) UnreadAfter(ctx context.Context, channelID, afterMessageID, userID string) (models.Unread, error) {
	iter := s.session.Query(
		`SELECT author_id, message_type, deleted, mentioned_user_ids, mentioned_role_ids, mention_everyone
		 FROM meza.messages
		 WHERE channel_id = ? AND message_id > ?
		 LIMIT ?`,
		channelID, afterMessageID, unreadLimit,
	).WithContext(ctx).Consistency(gocql.One).Iter()

	var unread models.Unread
	var authorID string
	var msgType uint32
	var deleted, everyone bool
	var userIDs, roleIDs []string
	for iter.Scan(&authorID, &msgType, &deleted, &userIDs, &roleIDs, &everyone) {
		// Exclude system messages from unread counts.
		if msgType == 0 && !deleted && authorID != userID {
			unread.Count++
			direct := slices.Contains(userIDs, userID)
			if direct || everyone || len(roleIDs) > 0 {
				unread.Mentions = append(unread.Mentions, models.UnreadMention{
					Direct: direct, Everyone: everyone, RoleIDs: roleIDs,
				})
			}
		}
		// A fresh slice for the next row: roleIDs may be kept above.
		userIDs, roleIDs = nil, nil
	}
	if err := iter.Close(); err != nil {
		return models.Unread{}, fmt.Errorf("reading messages after %s: %w", afterMessageID, err)
	}
	return unread, nil
}

func (s *MessageStore) GetMessagesByIDs(_ context.Context, channelID string, messageIDs []string) (map[string]*models.Message, error) {
	if len(messageIDs) == 0 {
		return map[string]*models.Message{}, nil
	}

	// Single-partition IN query -- efficient in ScyllaDB.
	iter := s.session.Query(
		`SELECT channel_id, message_id, author_id, encrypted_content,
		        attachment_ids, reply_to_id, mentioned_user_ids, mentioned_role_ids, mention_everyone,
		        created_at, edited_at, deleted, key_version, message_type
		 FROM messages WHERE channel_id = ? AND message_id IN ?`,
		channelID, messageIDs,
	).Consistency(gocql.One).Iter()

	result := make(map[string]*models.Message, len(messageIDs))
	var msg models.Message
	for iter.Scan(
		&msg.ChannelID, &msg.MessageID, &msg.AuthorID,
		&msg.EncryptedContent, &msg.AttachmentIDs,
		&msg.ReplyToID, &msg.MentionedUserIDs, &msg.MentionedRoleIDs, &msg.MentionEveryone,
		&msg.CreatedAt, &msg.EditedAt, &msg.Deleted, &msg.KeyVersion, &msg.Type,
	) {
		m := msg
		result[m.MessageID] = &m
		msg = models.Message{}
	}
	if err := iter.Close(); err != nil {
		return nil, fmt.Errorf("query messages by IDs: %w", err)
	}
	return result, nil
}

// InsertReplyIndex writes at createdAt, as InsertMessage does, so a late
// repeat of a send can't bring back an entry its reply's deletion removed.
func (s *MessageStore) InsertReplyIndex(_ context.Context, channelID, replyToID, messageID, authorID string, createdAt time.Time) error {
	return writtenAt(s.session.Query(
		`INSERT INTO message_replies (channel_id, reply_to_id, message_id, author_id, created_at)
		 VALUES (?, ?, ?, ?, ?)`,
		channelID, replyToID, messageID, authorID, createdAt,
	).Consistency(gocql.One), createdAt).Exec()
}

func (s *MessageStore) DeleteReplyIndex(_ context.Context, channelID, replyToID, messageID string) error {
	return s.session.Query(
		`DELETE FROM message_replies WHERE channel_id = ? AND reply_to_id = ? AND message_id = ?`,
		channelID, replyToID, messageID,
	).Consistency(gocql.One).Exec()
}

const (
	defaultReplyLimit = 50
	maxReplyLimit     = 50
)

func (s *MessageStore) GetReplies(_ context.Context, channelID, messageID string, limit int) ([]*models.ReplyEntry, int, error) {
	if limit <= 0 {
		limit = defaultReplyLimit
	}
	if limit > maxReplyLimit {
		limit = maxReplyLimit
	}

	// Count total replies in the partition (cheap single-partition query).
	var totalCount int
	if err := s.session.Query(
		`SELECT COUNT(*) FROM message_replies WHERE channel_id = ? AND reply_to_id = ?`,
		channelID, messageID,
	).Consistency(gocql.One).Scan(&totalCount); err != nil {
		return nil, 0, fmt.Errorf("counting replies: %w", err)
	}

	// Fetch reply entries up to limit.
	iter := s.session.Query(
		`SELECT message_id, author_id, created_at
		 FROM message_replies WHERE channel_id = ? AND reply_to_id = ? LIMIT ?`,
		channelID, messageID, limit,
	).Consistency(gocql.One).Iter()

	var entries []*models.ReplyEntry
	var entry models.ReplyEntry
	for iter.Scan(&entry.MessageID, &entry.AuthorID, &entry.CreatedAt) {
		e := entry
		entries = append(entries, &e)
		entry = models.ReplyEntry{}
	}
	if err := iter.Close(); err != nil {
		return nil, 0, fmt.Errorf("querying replies: %w", err)
	}

	return entries, totalCount, nil
}
