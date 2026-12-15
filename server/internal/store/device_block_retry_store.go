package store

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// PendingDeviceBlock is a device block that failed and is waiting to be
// retried.
type PendingDeviceBlock struct {
	DeviceID      string
	Until         time.Time // when every token issued to the device has expired
	Attempts      int
	NextAttemptAt time.Time
}

// DeviceBlockRetryStore persists failed device blocks in PostgreSQL so their
// retries survive a restart of the auth service.
type DeviceBlockRetryStore struct {
	pool *pgxpool.Pool
}

// NewDeviceBlockRetryStore creates a DeviceBlockRetryStore.
func NewDeviceBlockRetryStore(pool *pgxpool.Pool) *DeviceBlockRetryStore {
	return &DeviceBlockRetryStore{pool: pool}
}

// EnqueueDeviceBlock records a block to retry at nextAttempt. Enqueuing a
// device that is already pending keeps the later deadline and the earlier
// next attempt.
func (s *DeviceBlockRetryStore) EnqueueDeviceBlock(ctx context.Context, deviceID string, until, nextAttempt time.Time) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO device_block_retries (device_id, until, next_attempt_at)
		VALUES ($1, $2, $3)
		ON CONFLICT (device_id) DO UPDATE SET
			until = GREATEST(device_block_retries.until, EXCLUDED.until),
			next_attempt_at = LEAST(device_block_retries.next_attempt_at, EXCLUDED.next_attempt_at)`,
		deviceID, until, nextAttempt)
	if err != nil {
		return fmt.Errorf("enqueue device block: %w", err)
	}
	return nil
}

// DueDeviceBlocks returns up to limit pending blocks whose next attempt is at
// or before now, oldest first.
func (s *DeviceBlockRetryStore) DueDeviceBlocks(ctx context.Context, now time.Time, limit int) ([]PendingDeviceBlock, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT device_id, until, attempts, next_attempt_at
		FROM device_block_retries
		WHERE next_attempt_at <= $1
		ORDER BY next_attempt_at
		LIMIT $2`, now, limit)
	if err != nil {
		return nil, fmt.Errorf("query due device blocks: %w", err)
	}
	defer rows.Close()
	var out []PendingDeviceBlock
	for rows.Next() {
		var p PendingDeviceBlock
		if err := rows.Scan(&p.DeviceID, &p.Until, &p.Attempts, &p.NextAttemptAt); err != nil {
			return nil, fmt.Errorf("scan device block: %w", err)
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate device blocks: %w", err)
	}
	return out, nil
}

// RescheduleDeviceBlock records a failed attempt and when to try next.
func (s *DeviceBlockRetryStore) RescheduleDeviceBlock(ctx context.Context, deviceID string, attempts int, nextAttempt time.Time) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE device_block_retries SET attempts = $2, next_attempt_at = $3
		WHERE device_id = $1`, deviceID, attempts, nextAttempt)
	if err != nil {
		return fmt.Errorf("reschedule device block: %w", err)
	}
	return nil
}

// DeleteDeviceBlock drops a pending block once it succeeded or expired.
func (s *DeviceBlockRetryStore) DeleteDeviceBlock(ctx context.Context, deviceID string) error {
	if _, err := s.pool.Exec(ctx, `DELETE FROM device_block_retries WHERE device_id = $1`, deviceID); err != nil {
		return fmt.Errorf("delete device block: %w", err)
	}
	return nil
}
