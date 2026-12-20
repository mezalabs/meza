package store

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/models"
)

// ReadStateStore implements ReadStateStorer using PostgreSQL.
type ReadStateStore struct {
	pool *pgxpool.Pool
}

// NewReadStateStore creates a new ReadStateStore backed by a pgxpool.Pool.
func NewReadStateStore(pool *pgxpool.Pool) *ReadStateStore {
	return &ReadStateStore{pool: pool}
}

func (s *ReadStateStore) UpsertReadState(ctx context.Context, userID, channelID, messageID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx,
		`INSERT INTO channel_read_states (user_id, channel_id, last_read_message_id, updated_at)
		 VALUES ($1, $2, $3, now())
		 ON CONFLICT (user_id, channel_id)
		 DO UPDATE SET last_read_message_id = EXCLUDED.last_read_message_id,
		               updated_at = now()
		 WHERE channel_read_states.last_read_message_id < EXCLUDED.last_read_message_id`,
		userID, channelID, messageID,
	)
	if err != nil {
		return fmt.Errorf("upsert read state: %w", err)
	}
	return nil
}

func (s *ReadStateStore) GetReadState(ctx context.Context, userID, channelID string) (*models.ReadState, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var rs models.ReadState
	err := s.pool.QueryRow(ctx,
		`SELECT user_id, channel_id, last_read_message_id, updated_at
		 FROM channel_read_states
		 WHERE user_id = $1 AND channel_id = $2`,
		userID, channelID,
	).Scan(&rs.UserID, &rs.ChannelID, &rs.LastReadMessageID, &rs.UpdatedAt)
	if err != nil {
		if err == pgx.ErrNoRows {
			return nil, nil
		}
		return nil, fmt.Errorf("get read state: %w", err)
	}
	return &rs, nil
}

func (s *ReadStateStore) GetReadStates(ctx context.Context, userID string) ([]models.ReadState, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT user_id, channel_id, last_read_message_id, updated_at
		 FROM channel_read_states
		 WHERE user_id = $1`,
		userID,
	)
	if err != nil {
		return nil, fmt.Errorf("query read states: %w", err)
	}
	defer rows.Close()

	var states []models.ReadState
	for rows.Next() {
		var rs models.ReadState
		if err := rows.Scan(&rs.UserID, &rs.ChannelID, &rs.LastReadMessageID, &rs.UpdatedAt); err != nil {
			return nil, fmt.Errorf("scan read state: %w", err)
		}
		states = append(states, rs)
	}
	return states, rows.Err()
}

// UnreadStarts returns the latest of: when the user joined the server, when
// they were added to the private channel, DM or group DM, and when the server
// began to report channels nobody has opened (unread_counting_start). When a
// role or a permission made a channel visible isn't recorded, so there it is
// when they joined.
//
// A declined DM is left out, as its messages are kept from the recipient, and
// so is a channel that does have a read state by now.
func (s *ReadStateStore) UnreadStarts(ctx context.Context, userID string, channelIDs []string) (map[string]time.Time, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	// GREATEST skips NULLs. A channel_members row says nothing about a public
	// channel, which the user could see before it.
	rows, err := s.pool.Query(ctx,
		`SELECT c.id, GREATEST(start.started_at, m.joined_at, cm.added_at)
		 FROM channels c
		 CROSS JOIN unread_counting_start start
		 LEFT JOIN members m ON m.server_id = c.server_id AND m.user_id = $1
		 LEFT JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = $1 AND c.is_private
		 WHERE c.id = ANY($2) AND c.dm_status <> 'declined'
		   AND NOT EXISTS (SELECT 1 FROM channel_read_states rs WHERE rs.user_id = $1 AND rs.channel_id = c.id)`,
		userID, channelIDs,
	)
	if err != nil {
		return nil, fmt.Errorf("query unread starts: %w", err)
	}
	starts := make(map[string]time.Time, len(channelIDs))
	var id string
	var at time.Time
	if _, err := pgx.ForEachRow(rows, []any{&id, &at}, func() error { starts[id] = at; return nil }); err != nil {
		return nil, fmt.Errorf("read unread starts: %w", err)
	}
	return starts, nil
}

func (s *ReadStateStore) MarkServerAsRead(ctx context.Context, userID string, channelIDs []string, messageIDs []string) error {
	if len(channelIDs) != len(messageIDs) || len(channelIDs) == 0 {
		return nil
	}

	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	batch := &pgx.Batch{}
	for i := range channelIDs {
		batch.Queue(
			`INSERT INTO channel_read_states (user_id, channel_id, last_read_message_id, updated_at)
			 VALUES ($1, $2, $3, now())
			 ON CONFLICT (user_id, channel_id)
			 DO UPDATE SET last_read_message_id = EXCLUDED.last_read_message_id,
			               updated_at = now()
			 WHERE channel_read_states.last_read_message_id < EXCLUDED.last_read_message_id`,
			userID, channelIDs[i], messageIDs[i],
		)
	}

	results := s.pool.SendBatch(ctx, batch)
	defer results.Close()

	for range channelIDs {
		if _, err := results.Exec(); err != nil {
			return fmt.Errorf("mark server as read: %w", err)
		}
	}
	return nil
}
