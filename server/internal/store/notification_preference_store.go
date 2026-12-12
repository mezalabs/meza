package store

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/notifyprefs"
)

// NotificationPreferenceStore implements NotificationPreferenceStorer using PostgreSQL.
type NotificationPreferenceStore struct {
	pool *pgxpool.Pool
}

// NewNotificationPreferenceStore creates a new NotificationPreferenceStore backed by a pgxpool.Pool.
func NewNotificationPreferenceStore(pool *pgxpool.Pool) *NotificationPreferenceStore {
	return &NotificationPreferenceStore{pool: pool}
}

const notificationPreferenceColumns = `user_id, scope_type, scope_id, COALESCE(level, ''), muted, mute_ends_at,
	suppress_everyone, suppress_roles, mobile_push, updated_at`

type rowScanner interface {
	Scan(dest ...any) error
}

func scanNotificationPreference(r rowScanner) (*models.NotificationPreference, error) {
	var p models.NotificationPreference
	if err := r.Scan(&p.UserID, &p.ScopeType, &p.ScopeID, &p.Level, &p.Muted, &p.MuteEndsAt,
		&p.SuppressEveryone, &p.SuppressRoles, &p.MobilePush, &p.UpdatedAt); err != nil {
		return nil, err
	}
	return &p, nil
}

func (s *NotificationPreferenceStore) GetPreferences(ctx context.Context, userID string) ([]*models.NotificationPreference, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT `+notificationPreferenceColumns+`
		 FROM notification_preferences WHERE user_id = $1`,
		userID,
	)
	if err != nil {
		return nil, fmt.Errorf("query notification preferences: %w", err)
	}
	defer rows.Close()

	var prefs []*models.NotificationPreference
	for rows.Next() {
		p, err := scanNotificationPreference(rows)
		if err != nil {
			return nil, fmt.Errorf("scan notification preference: %w", err)
		}
		prefs = append(prefs, p)
	}
	return prefs, rows.Err()
}

// GetPreference returns one scope's row, or nil when the user has none.
func (s *NotificationPreferenceStore) GetPreference(ctx context.Context, userID, scopeType, scopeID string) (*models.NotificationPreference, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT `+notificationPreferenceColumns+`
		 FROM notification_preferences WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3`,
		userID, scopeType, scopeID,
	)
	if err != nil {
		return nil, fmt.Errorf("query notification preference: %w", err)
	}
	defer rows.Close()
	if !rows.Next() {
		return nil, rows.Err()
	}
	p, err := scanNotificationPreference(rows)
	if err != nil {
		return nil, fmt.Errorf("scan notification preference: %w", err)
	}
	return p, nil
}

// GetScopedPreferencesForUsers returns, for each user that has any, the rows
// that apply to a message in channelID: global, plus server and category when
// the channel has them. One query for the whole recipient list. Users with no
// rows are absent from the map; notifyprefs.Resolve treats that as defaults.
func (s *NotificationPreferenceStore) GetScopedPreferencesForUsers(ctx context.Context, userIDs []string, serverID, categoryID, channelID string) (map[string]*notifyprefs.Scoped, error) {
	if len(userIDs) == 0 {
		return map[string]*notifyprefs.Scoped{}, nil
	}

	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	// Empty server/category IDs (DMs, uncategorised channels) match nothing:
	// no row has an empty scope_id outside the global scope.
	rows, err := s.pool.Query(ctx,
		`SELECT `+notificationPreferenceColumns+`
		 FROM notification_preferences
		 WHERE user_id = ANY($1) AND (
		   (scope_type = 'global' AND scope_id = '') OR
		   (scope_type = 'server' AND scope_id = $2 AND $2 <> '') OR
		   (scope_type = 'category' AND scope_id = $3 AND $3 <> '') OR
		   (scope_type = 'channel' AND scope_id = $4)
		 )`,
		userIDs, serverID, categoryID, channelID,
	)
	if err != nil {
		return nil, fmt.Errorf("query scoped notification preferences: %w", err)
	}
	defer rows.Close()

	result := make(map[string]*notifyprefs.Scoped)
	for rows.Next() {
		p, err := scanNotificationPreference(rows)
		if err != nil {
			return nil, fmt.Errorf("scan scoped notification preference: %w", err)
		}
		sc := result[p.UserID]
		if sc == nil {
			sc = &notifyprefs.Scoped{}
			result[p.UserID] = sc
		}
		switch p.ScopeType {
		case models.NotifyScopeGlobal:
			sc.Global = p
		case models.NotifyScopeServer:
			sc.Server = p
		case models.NotifyScopeCategory:
			sc.Category = p
		case models.NotifyScopeChannel:
			sc.Channel = p
		}
	}
	return result, rows.Err()
}

// UpsertPreference stores every field of the row, replacing what was there.
func (s *NotificationPreferenceStore) UpsertPreference(ctx context.Context, pref *models.NotificationPreference) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx,
		`INSERT INTO notification_preferences
		   (user_id, scope_type, scope_id, level, muted, mute_ends_at, suppress_everyone, suppress_roles, mobile_push, updated_at)
		 VALUES ($1, $2, $3, NULLIF($4, ''), $5, $6, $7, $8, $9, now())
		 ON CONFLICT (user_id, scope_type, scope_id)
		 DO UPDATE SET level = EXCLUDED.level, muted = EXCLUDED.muted, mute_ends_at = EXCLUDED.mute_ends_at,
		   suppress_everyone = EXCLUDED.suppress_everyone, suppress_roles = EXCLUDED.suppress_roles,
		   mobile_push = EXCLUDED.mobile_push, updated_at = now()`,
		pref.UserID, pref.ScopeType, pref.ScopeID, pref.Level, pref.Muted, pref.MuteEndsAt,
		pref.SuppressEveryone, pref.SuppressRoles, pref.MobilePush,
	)
	if err != nil {
		return fmt.Errorf("upsert notification preference: %w", err)
	}
	return nil
}

func (s *NotificationPreferenceStore) DeletePreference(ctx context.Context, userID, scopeType, scopeID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx,
		`DELETE FROM notification_preferences WHERE user_id = $1 AND scope_type = $2 AND scope_id = $3`,
		userID, scopeType, scopeID,
	)
	if err != nil {
		return fmt.Errorf("delete notification preference: %w", err)
	}
	return nil
}
