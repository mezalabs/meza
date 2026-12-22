package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/models"
)

// ErrDeviceNotFound is returned by DeleteDevice when the user has no such
// device.
var ErrDeviceNotFound = errors.New("device not found")

// ErrSessionEnded is returned by UpsertDevice when the device has no live
// session (refresh token) any more.
var ErrSessionEnded = errors.New("device session ended")

// DeviceStore implements DeviceStorer using PostgreSQL.
type DeviceStore struct {
	pool *pgxpool.Pool
}

// NewDeviceStore creates a new DeviceStore backed by a pgxpool.Pool.
func NewDeviceStore(pool *pgxpool.Pool) *DeviceStore {
	return &DeviceStore{pool: pool}
}

// UpsertDevice saves a device of a signed-in session. It returns
// ErrSessionEnded if the device has no live refresh token, so a request that
// was already in flight when the device signed out can't bring its push row
// back. Checked under the session lock, which Logout holds while it deletes.
func (s *DeviceStore) UpsertDevice(ctx context.Context, device *models.Device) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	return withSessionLock(ctx, s.pool, userByID, device.UserID, func(tx pgx.Tx, _ string) error {
		var live bool
		if err := tx.QueryRow(ctx,
			`SELECT EXISTS (SELECT 1 FROM refresh_tokens
			                WHERE user_id = $1 AND device_id = $2 AND expires_at > now())`,
			device.UserID, device.ID,
		).Scan(&live); err != nil {
			return fmt.Errorf("upsert device: %w", err)
		}
		if !live {
			return ErrSessionEnded
		}
		return upsertDevice(ctx, tx, device)
	})
}

// execer is a pool or a transaction.
type execer interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

func upsertDevice(ctx context.Context, db execer, device *models.Device) error {
	// A push token or web-push endpoint addresses one app install, not one
	// account: when push is enabled with it here, take it off every other
	// device row (any user) still holding it, so an account signed in on
	// this install before stops getting its pushes here.
	_, err := db.Exec(ctx,
		`WITH released AS (
		   UPDATE devices SET `+clearPush+`
		   WHERE $9 AND id != $1
		     AND ((push_token IS NOT NULL AND push_token = $8)
		       OR (push_endpoint IS NOT NULL AND push_endpoint = $5))
		 )
		 INSERT INTO devices (id, user_id, device_name, platform, push_endpoint, push_p256dh, push_auth, push_token, push_enabled, device_public_key, device_signature, created_at, updated_at, last_seen_at)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now(), now(), now())
		 ON CONFLICT (id)
		 DO UPDATE SET device_name = CASE WHEN EXCLUDED.device_name != '' THEN EXCLUDED.device_name ELSE devices.device_name END,
		               platform = EXCLUDED.platform,
		               push_endpoint = EXCLUDED.push_endpoint,
		               push_p256dh = EXCLUDED.push_p256dh,
		               push_auth = EXCLUDED.push_auth,
		               push_token = EXCLUDED.push_token,
		               push_enabled = EXCLUDED.push_enabled,
		               device_public_key = EXCLUDED.device_public_key,
		               device_signature = EXCLUDED.device_signature,
		               updated_at = now(),
		               last_seen_at = now()`,
		device.ID, device.UserID, device.DeviceName, device.Platform,
		nilIfEmpty(device.PushEndpoint), nilIfEmpty(device.PushP256dh), nilIfEmpty(device.PushAuth),
		nilIfEmpty(device.PushToken), device.PushEnabled,
		nilIfEmpty(device.DevicePublicKey), nilIfEmpty(device.DeviceSignature),
	)
	if err != nil {
		return fmt.Errorf("upsert device: %w", err)
	}
	return nil
}

func (s *DeviceStore) GetDevice(ctx context.Context, userID, deviceID string) (*models.Device, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var d models.Device
	var pushEndpoint, pushP256dh, pushAuth, pushToken, devicePubKey, deviceSig *string
	err := s.pool.QueryRow(ctx,
		`SELECT id, user_id, device_name, platform, push_endpoint, push_p256dh, push_auth, push_token, push_enabled, device_public_key, device_signature, created_at, updated_at, last_seen_at
		 FROM devices WHERE user_id = $1 AND id = $2`,
		userID, deviceID,
	).Scan(&d.ID, &d.UserID, &d.DeviceName, &d.Platform, &pushEndpoint, &pushP256dh, &pushAuth, &pushToken, &d.PushEnabled, &devicePubKey, &deviceSig, &d.CreatedAt, &d.UpdatedAt, &d.LastSeenAt)
	if err != nil {
		if err == pgx.ErrNoRows {
			return nil, nil
		}
		return nil, fmt.Errorf("get device: %w", err)
	}
	d.PushEndpoint = derefStr(pushEndpoint)
	d.PushP256dh = derefStr(pushP256dh)
	d.PushAuth = derefStr(pushAuth)
	d.PushToken = derefStr(pushToken)
	d.DevicePublicKey = derefStr(devicePubKey)
	d.DeviceSignature = derefStr(deviceSig)
	return &d, nil
}

func (s *DeviceStore) GetUserDevices(ctx context.Context, userID string) ([]*models.Device, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT id, user_id, device_name, platform, push_endpoint, push_p256dh, push_auth, push_token, push_enabled, device_public_key, device_signature, created_at, updated_at, last_seen_at
		 FROM devices WHERE user_id = $1 ORDER BY last_seen_at DESC`,
		userID,
	)
	if err != nil {
		return nil, fmt.Errorf("query devices: %w", err)
	}
	defer rows.Close()
	return scanDevices(rows)
}

func (s *DeviceStore) GetPushEnabledDevices(ctx context.Context, userID string) ([]*models.Device, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT id, user_id, device_name, platform, push_endpoint, push_p256dh, push_auth, push_token, push_enabled, device_public_key, device_signature, created_at, updated_at, last_seen_at
		 FROM devices WHERE user_id = $1 AND push_enabled = true`,
		userID,
	)
	if err != nil {
		return nil, fmt.Errorf("query push-enabled devices: %w", err)
	}
	defer rows.Close()
	return scanDevices(rows)
}

func (s *DeviceStore) GetPushEnabledDevicesForUsers(ctx context.Context, userIDs []string) (map[string][]*models.Device, error) {
	if len(userIDs) == 0 {
		return nil, nil
	}

	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT id, user_id, device_name, platform, push_endpoint, push_p256dh, push_auth, push_token, push_enabled, device_public_key, device_signature, created_at, updated_at, last_seen_at
		 FROM devices WHERE user_id = ANY($1) AND push_enabled = true`,
		userIDs,
	)
	if err != nil {
		return nil, fmt.Errorf("query push-enabled devices for users: %w", err)
	}
	defer rows.Close()

	devices, err := scanDevices(rows)
	if err != nil {
		return nil, err
	}

	result := make(map[string][]*models.Device, len(userIDs))
	for _, d := range devices {
		result[d.UserID] = append(result[d.UserID], d)
	}
	return result, nil
}

func (s *DeviceStore) DeleteAllOtherDevices(ctx context.Context, userID, currentDeviceID string) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var ids []string
	err := withSessionLock(ctx, s.pool, userByID, userID, func(tx pgx.Tx, _ string) error {
		var err error
		ids, err = endSessions(ctx, tx, userID, currentDeviceID)
		return err
	})
	if err != nil {
		return nil, fmt.Errorf("delete all other devices: %w", err)
	}
	return ids, nil
}

func (s *DeviceStore) DeleteDevice(ctx context.Context, userID, deviceID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var deleted int64
	err := withSessionLock(ctx, s.pool, userByID, userID, func(tx pgx.Tx, _ string) error {
		tag, err := tx.Exec(ctx,
			`WITH tokens AS (DELETE FROM refresh_tokens WHERE user_id = $1 AND device_id = $2)
			 DELETE FROM devices WHERE user_id = $1 AND id = $2`,
			userID, deviceID,
		)
		deleted = tag.RowsAffected()
		return err
	})
	if err != nil {
		return fmt.Errorf("delete device: %w", err)
	}
	// Checked after the commit: without a device row, its tokens still go.
	if deleted == 0 {
		return ErrDeviceNotFound
	}
	return nil
}

// clearPush is the SET list that turns push off for a device and forgets its
// push token and web-push subscription.
const clearPush = `push_enabled = false, push_token = NULL, push_endpoint = NULL,
		push_p256dh = NULL, push_auth = NULL, updated_at = now()`

// DisablePush turns off push for one device and forgets its push token and
// web-push subscription. It touches nothing else, so a device the push
// service has dropped still ages out by last_seen_at.
func (s *DeviceStore) DisablePush(ctx context.Context, userID, deviceID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx,
		`UPDATE devices SET `+clearPush+` WHERE user_id = $1 AND id = $2`,
		userID, deviceID,
	)
	if err != nil {
		return fmt.Errorf("disable push: %w", err)
	}
	return nil
}

func (s *DeviceStore) TouchLastSeen(ctx context.Context, userID, deviceID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx,
		`UPDATE devices SET last_seen_at = now() WHERE user_id = $1 AND id = $2`,
		userID, deviceID,
	)
	if err != nil {
		return fmt.Errorf("touch last seen: %w", err)
	}
	return nil
}

// maintenanceQueryTimeout bounds background maintenance queries (the device
// reaper's bulk DELETE) which have no request-latency SLA and can legitimately
// run longer than defaultQueryTimeout — a large first sweep under the 5s request
// timeout would otherwise cancel, roll back, and reap nothing every run.
const maintenanceQueryTimeout = 2 * time.Minute

// PruneStaleWebDevices deletes web device rows whose last_seen_at is older than
// olderThan. Scoped to platform='web': web push subscriptions never return
// 404/410 while dormant-but-valid, so they linger forever; iOS/Android rows
// self-clean via FCM unregister, so they are intentionally left untouched.
func (s *DeviceStore) PruneStaleWebDevices(ctx context.Context, olderThan time.Duration) (int64, error) {
	ctx, cancel := context.WithTimeout(ctx, maintenanceQueryTimeout)
	defer cancel()

	cutoff := time.Now().Add(-olderThan)
	tag, err := s.pool.Exec(ctx,
		`DELETE FROM devices WHERE platform = 'web' AND last_seen_at < $1`,
		cutoff,
	)
	if err != nil {
		return 0, fmt.Errorf("prune stale web devices: %w", err)
	}
	return tag.RowsAffected(), nil
}

func scanDevices(rows pgx.Rows) ([]*models.Device, error) {
	var devices []*models.Device
	for rows.Next() {
		var d models.Device
		var pushEndpoint, pushP256dh, pushAuth, pushToken, devicePubKey, deviceSig *string
		if err := rows.Scan(&d.ID, &d.UserID, &d.DeviceName, &d.Platform, &pushEndpoint, &pushP256dh, &pushAuth, &pushToken, &d.PushEnabled, &devicePubKey, &deviceSig, &d.CreatedAt, &d.UpdatedAt, &d.LastSeenAt); err != nil {
			return nil, fmt.Errorf("scan device: %w", err)
		}
		d.PushEndpoint = derefStr(pushEndpoint)
		d.PushP256dh = derefStr(pushP256dh)
		d.PushAuth = derefStr(pushAuth)
		d.PushToken = derefStr(pushToken)
		d.DevicePublicKey = derefStr(devicePubKey)
		d.DeviceSignature = derefStr(deviceSig)
		devices = append(devices, &d)
	}
	return devices, rows.Err()
}

func nilIfEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func derefStr(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
