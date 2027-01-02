package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/models"
)

// ChannelPurgeStore implements ChannelPurgeStorer using PostgreSQL. Channels
// are queued by a trigger on their deletion (migration
// channel_message_purges), never by this store.
type ChannelPurgeStore struct {
	pool *pgxpool.Pool
}

func NewChannelPurgeStore(pool *pgxpool.Pool) *ChannelPurgeStore {
	return &ChannelPurgeStore{pool: pool}
}

func (s *ChannelPurgeStore) ClaimDuePurge(ctx context.Context, lease time.Duration) (*models.ChannelPurge, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var p models.ChannelPurge
	err := s.pool.QueryRow(ctx,
		`UPDATE channel_message_purges SET due_at = now() + $1::interval
		  WHERE channel_id = (SELECT channel_id FROM channel_message_purges
		                       WHERE due_at <= now()
		                       ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED)
		 RETURNING channel_id, held_message_ids, scan_cursor, replies_done, messages_done`,
		lease,
	).Scan(&p.ChannelID, &p.HeldMessageIDs, &p.ScanCursor, &p.RepliesDone, &p.MessagesDone)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("claim channel purge: %w", err)
	}
	return &p, nil
}

func (s *ChannelPurgeStore) SavePurge(ctx context.Context, p *models.ChannelPurge, dueIn time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	held := p.HeldMessageIDs
	if held == nil {
		held = []string{}
	}
	if _, err := s.pool.Exec(ctx,
		`UPDATE channel_message_purges
		    SET held_message_ids = $2, scan_cursor = $3, replies_done = $4, messages_done = $5,
		        due_at = now() + $6::interval
		  WHERE channel_id = $1`,
		p.ChannelID, held, p.ScanCursor, p.RepliesDone, p.MessagesDone, dueIn,
	); err != nil {
		return fmt.Errorf("save channel purge: %w", err)
	}
	return nil
}

func (s *ChannelPurgeStore) FinishPurge(ctx context.Context, channelID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	if _, err := s.pool.Exec(ctx, `DELETE FROM channel_message_purges WHERE channel_id = $1`, channelID); err != nil {
		return fmt.Errorf("finish channel purge: %w", err)
	}
	return nil
}

func (s *ChannelPurgeStore) ChannelExists(ctx context.Context, channelID string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var exists bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM channels WHERE id = $1)`, channelID).Scan(&exists); err != nil {
		return false, fmt.Errorf("check channel exists: %w", err)
	}
	return exists, nil
}

func (s *ChannelPurgeStore) HeldMessages(ctx context.Context, messageIDs []string) ([]string, error) {
	if len(messageIDs) == 0 {
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT DISTINCT target_message_id FROM reports
		  WHERE target_message_id = ANY($1) AND snapshot_purged_at IS NULL`,
		messageIDs)
	if err != nil {
		return nil, fmt.Errorf("find held messages: %w", err)
	}
	held, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, fmt.Errorf("find held messages: %w", err)
	}
	return held, nil
}
