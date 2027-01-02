package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/models"
)

// unmarshalJSONField unmarshals JSON data into dst, logging a warning on failure.
func unmarshalJSONField(data []byte, dst any, field, userID string) {
	if len(data) > 0 {
		if err := json.Unmarshal(data, dst); err != nil {
			slog.Warn("failed to unmarshal user JSON field",
				"field", field, "user_id", userID, "error", err)
		}
	}
}

const defaultQueryTimeout = 5 * time.Second

// AuthStore implements AuthStorer using PostgreSQL.
type AuthStore struct {
	pool *pgxpool.Pool
}

// NewAuthStore creates a new AuthStore backed by a pgxpool.Pool.
func NewAuthStore(pool *pgxpool.Pool) *AuthStore {
	return &AuthStore{pool: pool}
}

func (s *AuthStore) CreateUser(ctx context.Context, user *models.User, authKeyHash string, salt []byte, encryptedBundle models.EncryptedBundle) (*models.User, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	_, err = tx.Exec(ctx,
		`INSERT INTO users (id, email, username, display_name, avatar_url, created_at)
		 VALUES ($1, $2, $3, $4, $5, $6)`,
		user.ID, user.Email, user.Username, user.DisplayName, user.AvatarURL, user.CreatedAt,
	)
	if err != nil {
		return nil, fmt.Errorf("insert user: %w", err)
	}

	// Insert user_auth with auth credentials and encrypted identity key bundle.
	_, err = tx.Exec(ctx,
		`INSERT INTO user_auth (user_id, auth_key_hash, salt, encrypted_key_bundle, key_bundle_iv, recovery_encrypted_key_bundle, recovery_key_bundle_iv, recovery_verifier_hash)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
		user.ID, authKeyHash, salt,
		encryptedBundle.EncryptedKeyBundle, encryptedBundle.KeyBundleIV,
		encryptedBundle.RecoveryEncryptedKeyBundle, encryptedBundle.RecoveryKeyBundleIV,
		encryptedBundle.RecoveryVerifierHash,
	)
	if err != nil {
		return nil, fmt.Errorf("insert user_auth: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("commit tx: %w", err)
	}

	return user, nil
}

// UserExists reports whether the account exists and hasn't been deleted.
func (s *AuthStore) UserExists(ctx context.Context, userID string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var exists bool
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM users WHERE id = $1 AND deleted_at IS NULL)`, userID,
	).Scan(&exists)
	if err != nil {
		return false, fmt.Errorf("check user existence: %w", err)
	}
	return exists, nil
}

// GetUserDisplayName returns the display name and username for a user.
// Narrow PK lookup — two columns, no JSONB decode — for the notification hot
// path where the heavier GetUserByID would just throw most of its work away.
func (s *AuthStore) GetUserDisplayName(ctx context.Context, userID string) (displayName, username string, err error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	err = s.pool.QueryRow(ctx,
		`SELECT COALESCE(display_name,''), username FROM users WHERE id = $1`, userID,
	).Scan(&displayName, &username)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", "", fmt.Errorf("user not found")
		}
		return "", "", fmt.Errorf("query user display name: %w", err)
	}
	return displayName, username, nil
}

func (s *AuthStore) GetUserByID(ctx context.Context, userID string) (*models.User, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var u models.User
	var audioPrefsJSON []byte
	var connectionsJSON []byte
	err := s.pool.QueryRow(ctx,
		`SELECT id, COALESCE(email,''), username, COALESCE(display_name,''), COALESCE(avatar_url,''), emoji_scale, created_at,
		        COALESCE(bio,''), COALESCE(pronouns,''), COALESCE(banner_url,''), COALESCE(theme_color_primary,''), COALESCE(theme_color_secondary,''), simple_mode,
		        audio_preferences, dm_privacy,
		        is_federated, COALESCE(home_server,''), COALESCE(remote_user_id,''),
		        connections, friend_request_privacy, profile_privacy
		 FROM users WHERE id = $1`, userID,
	).Scan(&u.ID, &u.Email, &u.Username, &u.DisplayName, &u.AvatarURL, &u.EmojiScale, &u.CreatedAt,
		&u.Bio, &u.Pronouns, &u.BannerURL, &u.ThemeColorPrimary, &u.ThemeColorSecondary, &u.SimpleMode,
		&audioPrefsJSON, &u.DMPrivacy,
		&u.IsFederated, &u.HomeServer, &u.RemoteUserID,
		&connectionsJSON, &u.FriendRequestPrivacy, &u.ProfilePrivacy)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("user %w", ErrNotFound)
		}
		return nil, fmt.Errorf("query user: %w", err)
	}
	u.AudioPreferences = models.DefaultAudioPreferences()
	unmarshalJSONField(audioPrefsJSON, &u.AudioPreferences, "audio_preferences", u.ID)
	unmarshalJSONField(connectionsJSON, &u.Connections, "connections", u.ID)
	return &u, nil
}

func (s *AuthStore) UpdateUser(ctx context.Context, params UpdateUserParams) (*models.User, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var audioPrefsJSON *string
	if params.AudioPreferences != nil {
		b, err := json.Marshal(params.AudioPreferences)
		if err != nil {
			return nil, fmt.Errorf("marshal audio preferences: %w", err)
		}
		str := string(b)
		audioPrefsJSON = &str
	}

	var connectionsJSON *string
	if params.Connections != nil {
		b, err := json.Marshal(params.Connections)
		if err != nil {
			return nil, fmt.Errorf("marshal connections: %w", err)
		}
		str := string(b)
		connectionsJSON = &str
	}

	var u models.User
	var returnedAudioPrefsJSON []byte
	var returnedConnectionsJSON []byte
	// The URLs it had, read under the row lock the update takes, held to
	// the end: files are locked after it, as DeleteAccount locks them.
	var oldAvatar, oldBanner string
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx,
			`WITH old AS (SELECT avatar_url AS old_avatar, banner_url AS old_banner FROM users
			               WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE)
			 UPDATE users
			 SET display_name = COALESCE($2, display_name),
			     avatar_url = COALESCE($3, avatar_url),
			     emoji_scale = COALESCE($4, emoji_scale),
			     bio = COALESCE($5, bio),
			     pronouns = COALESCE($6, pronouns),
			     banner_url = COALESCE($7, banner_url),
			     theme_color_primary = COALESCE($8, theme_color_primary),
			     theme_color_secondary = COALESCE($9, theme_color_secondary),
			     simple_mode = COALESCE($10, simple_mode),
			     audio_preferences = COALESCE($11, audio_preferences),
			     dm_privacy = COALESCE($12, dm_privacy),
			     connections = COALESCE($13, connections),
			     friend_request_privacy = COALESCE($14, friend_request_privacy),
			     profile_privacy = COALESCE($15, profile_privacy),
			     updated_at = now()
			 FROM old
			 WHERE id = $1 AND deleted_at IS NULL
			 RETURNING id, COALESCE(email,''), username, COALESCE(display_name,''), COALESCE(avatar_url,''), emoji_scale, created_at,
			           COALESCE(bio,''), COALESCE(pronouns,''), COALESCE(banner_url,''), COALESCE(theme_color_primary,''), COALESCE(theme_color_secondary,''), simple_mode,
			           audio_preferences, dm_privacy, connections, friend_request_privacy, profile_privacy,
			           COALESCE(old_avatar, ''), COALESCE(old_banner, '')`,
			params.UserID, params.DisplayName, params.AvatarURL, params.EmojiScale, params.Bio, params.Pronouns, params.BannerURL, params.ThemeColorPrimary, params.ThemeColorSecondary, params.SimpleMode, audioPrefsJSON, params.DMPrivacy, connectionsJSON, params.FriendRequestPrivacy, params.ProfilePrivacy,
		).Scan(&u.ID, &u.Email, &u.Username, &u.DisplayName, &u.AvatarURL, &u.EmojiScale, &u.CreatedAt,
			&u.Bio, &u.Pronouns, &u.BannerURL, &u.ThemeColorPrimary, &u.ThemeColorSecondary, &u.SimpleMode,
			&returnedAudioPrefsJSON, &u.DMPrivacy, &returnedConnectionsJSON, &u.FriendRequestPrivacy, &u.ProfilePrivacy,
			&oldAvatar, &oldBanner); err != nil {
			return err
		}

		var added, replaced []string
		for _, c := range [][2]string{{oldAvatar, u.AvatarURL}, {oldBanner, u.BannerURL}} {
			if c[0] == c[1] {
				continue
			}
			if id, ok := mediaFileID(c[1]); ok {
				added = append(added, id)
			}
			if id, ok := mediaFileID(c[0]); ok {
				replaced = append(replaced, id)
			}
		}

		// A new avatar or banner mustn't be a file being freed. Taken FOR
		// SHARE, as emoji creates take theirs, so a release racing this
		// either sees this link or has already marked the file.
		if len(added) > 0 {
			rows, err := tx.Query(ctx, `SELECT status FROM attachments WHERE id = ANY($1) FOR SHARE`, added)
			if err != nil {
				return fmt.Errorf("check new profile files: %w", err)
			}
			statuses, err := pgx.CollectRows(rows, pgx.RowTo[string])
			if err != nil {
				return fmt.Errorf("check new profile files: %w", err)
			}
			if slices.Contains(statuses, models.AttachmentStatusDeleting) {
				return ErrFileUnavailable
			}
		}

		// A replaced avatar or banner is freed, if it was their own upload
		// and nothing else uses it.
		if len(replaced) == 0 {
			return nil
		}
		rows, err := tx.Query(ctx, `SELECT id FROM attachments WHERE id = ANY($2) AND `+ownProfileUpload, params.UserID, replaced)
		if err != nil {
			return fmt.Errorf("find replaced files: %w", err)
		}
		own, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return fmt.Errorf("find replaced files: %w", err)
		}
		return releaseFiles(ctx, tx, own)
	})
	switch {
	case errors.Is(err, ErrFileUnavailable):
		return nil, err
	case errors.Is(err, pgx.ErrNoRows):
		return nil, fmt.Errorf("user not found")
	case err != nil:
		return nil, fmt.Errorf("update user: %w", err)
	}
	u.AudioPreferences = models.DefaultAudioPreferences()
	unmarshalJSONField(returnedAudioPrefsJSON, &u.AudioPreferences, "audio_preferences", u.ID)
	unmarshalJSONField(returnedConnectionsJSON, &u.Connections, "connections", u.ID)
	return &u, nil
}

// mediaFileID is the attachment a /media/ URL links, as linksFile reads it:
// /media/<id> or its thumbnail, /media/<id>/thumb.
func mediaFileID(url string) (string, bool) {
	rest, ok := strings.CutPrefix(url, "/media/")
	if !ok {
		return "", false
	}
	id, _, _ := strings.Cut(rest, "/")
	return id, true
}

func (s *AuthStore) GetUsersByIDs(ctx context.Context, userIDs []string) ([]*models.User, error) {
	if len(userIDs) == 0 {
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT id, COALESCE(email,''), username, COALESCE(display_name,''), COALESCE(avatar_url,''), emoji_scale, created_at,
		        COALESCE(bio,''), COALESCE(pronouns,''), COALESCE(banner_url,''), COALESCE(theme_color_primary,''), COALESCE(theme_color_secondary,''), simple_mode,
		        audio_preferences, dm_privacy,
		        is_federated, COALESCE(home_server,''), COALESCE(remote_user_id,''),
		        connections, friend_request_privacy, profile_privacy
		 FROM users WHERE id = ANY($1)`, userIDs,
	)
	if err != nil {
		return nil, fmt.Errorf("query users by ids: %w", err)
	}
	defer rows.Close()

	var users []*models.User
	for rows.Next() {
		var u models.User
		var audioPrefsJSON []byte
		var connectionsJSON []byte
		if err := rows.Scan(&u.ID, &u.Email, &u.Username, &u.DisplayName, &u.AvatarURL, &u.EmojiScale, &u.CreatedAt,
			&u.Bio, &u.Pronouns, &u.BannerURL, &u.ThemeColorPrimary, &u.ThemeColorSecondary, &u.SimpleMode,
			&audioPrefsJSON, &u.DMPrivacy,
			&u.IsFederated, &u.HomeServer, &u.RemoteUserID,
			&connectionsJSON, &u.FriendRequestPrivacy, &u.ProfilePrivacy); err != nil {
			return nil, fmt.Errorf("scan user: %w", err)
		}
		u.AudioPreferences = models.DefaultAudioPreferences()
		unmarshalJSONField(audioPrefsJSON, &u.AudioPreferences, "audio_preferences", u.ID)
		unmarshalJSONField(connectionsJSON, &u.Connections, "connections", u.ID)
		users = append(users, &u)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate users: %w", err)
	}
	return users, nil
}

func (s *AuthStore) GetAuthDataByUserID(ctx context.Context, userID string) (*models.AuthData, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var a models.AuthData
	err := s.pool.QueryRow(ctx,
		`SELECT user_id, auth_key_hash, salt, encrypted_key_bundle, key_bundle_iv FROM user_auth WHERE user_id = $1`, userID,
	).Scan(&a.UserID, &a.AuthKeyHash, &a.Salt, &a.EncryptedKeyBundle, &a.KeyBundleIV)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("auth data %w", ErrNotFound)
		}
		return nil, fmt.Errorf("query auth data: %w", err)
	}
	return &a, nil
}

// getUserWithAuth fetches a user and auth data by a dynamic WHERE clause.
// The whereClause must use $1 for the single parameter.
func (s *AuthStore) getUserWithAuth(ctx context.Context, whereClause string, value string) (*models.User, *models.AuthData, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var u models.User
	var a models.AuthData
	var audioPrefsJSON []byte
	var connectionsJSON []byte
	err := s.pool.QueryRow(ctx,
		`SELECT u.id, COALESCE(u.email,''), u.username, COALESCE(u.display_name,''), COALESCE(u.avatar_url,''), u.emoji_scale, u.created_at,
		        COALESCE(u.bio,''), COALESCE(u.pronouns,''), COALESCE(u.banner_url,''), COALESCE(u.theme_color_primary,''), COALESCE(u.theme_color_secondary,''), u.simple_mode,
		        u.audio_preferences, u.dm_privacy, u.connections,
		        u.friend_request_privacy, u.profile_privacy,
		        a.auth_key_hash, a.salt, a.encrypted_key_bundle, a.key_bundle_iv
		 FROM users u JOIN user_auth a ON a.user_id = u.id
		 WHERE `+whereClause, value,
	).Scan(
		&u.ID, &u.Email, &u.Username, &u.DisplayName, &u.AvatarURL, &u.EmojiScale, &u.CreatedAt,
		&u.Bio, &u.Pronouns, &u.BannerURL, &u.ThemeColorPrimary, &u.ThemeColorSecondary, &u.SimpleMode,
		&audioPrefsJSON, &u.DMPrivacy, &connectionsJSON,
		&u.FriendRequestPrivacy, &u.ProfilePrivacy,
		&a.AuthKeyHash, &a.Salt, &a.EncryptedKeyBundle, &a.KeyBundleIV,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil, fmt.Errorf("user not found")
		}
		return nil, nil, fmt.Errorf("query user: %w", err)
	}
	u.AudioPreferences = models.DefaultAudioPreferences()
	unmarshalJSONField(audioPrefsJSON, &u.AudioPreferences, "audio_preferences", u.ID)
	unmarshalJSONField(connectionsJSON, &u.Connections, "connections", u.ID)
	a.UserID = u.ID
	return &u, &a, nil
}

func (s *AuthStore) GetUserByEmail(ctx context.Context, email string) (*models.User, *models.AuthData, error) {
	return s.getUserWithAuth(ctx, "u.email = $1 AND u.is_federated = false", email)
}

func (s *AuthStore) GetUserByUsername(ctx context.Context, username string) (*models.User, *models.AuthData, error) {
	return s.getUserWithAuth(ctx, "u.username = $1 AND u.is_federated = false", username)
}

// getSaltByWhere fetches a user's salt by a dynamic WHERE clause.
func (s *AuthStore) getSaltByWhere(ctx context.Context, whereClause string, value string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var salt []byte
	err := s.pool.QueryRow(ctx,
		`SELECT a.salt FROM user_auth a JOIN users u ON u.id = a.user_id WHERE `+whereClause, value,
	).Scan(&salt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("user not found")
		}
		return nil, fmt.Errorf("query salt: %w", err)
	}
	return salt, nil
}

func (s *AuthStore) GetSalt(ctx context.Context, email string) ([]byte, error) {
	return s.getSaltByWhere(ctx, "u.email = $1 AND u.is_federated = false", email)
}

func (s *AuthStore) GetSaltByUsername(ctx context.Context, username string) ([]byte, error) {
	return s.getSaltByWhere(ctx, "u.username = $1 AND u.is_federated = false", username)
}

// Conditions naming one user, for withSessionLock.
const (
	userByID           = `u.id = $1`
	userByEmail        = `u.email = $1`
	userByRefreshToken = `u.id = (SELECT user_id FROM refresh_tokens WHERE token_hash = $1)`
)

// withSessionLock runs fn in a transaction that holds the user's session lock:
// the users row, locked against everything but foreign-key checks. Whatever
// ends or renews a user's sessions, or starts one next to its device, must
// hold it. Otherwise a delete that waits for a rotation still has the snapshot
// from before it and misses the new token.
//
// The lock is taken by a statement of its own, and at read committed, so each
// statement in fn sees everything committed before the lock was granted. It
// comes before any other lock, so its holders can't deadlock with each other.
// userID is empty if there is no such user.
func withSessionLock(ctx context.Context, pool *pgxpool.Pool, where, value string, fn func(tx pgx.Tx, userID string) error) error {
	return pgx.BeginTxFunc(ctx, pool, sessionTx, func(tx pgx.Tx) error {
		userID, err := lockSessions(ctx, tx, where, value)
		if err != nil {
			return err
		}
		return fn(tx, userID)
	})
}

var sessionTx = pgx.TxOptions{IsoLevel: pgx.ReadCommitted}

// lockSessions takes the session lock in a sessionTx; see withSessionLock.
func lockSessions(ctx context.Context, tx pgx.Tx, where, value string) (userID string, err error) {
	err = tx.QueryRow(ctx, `SELECT u.id FROM users u WHERE `+where+` FOR NO KEY UPDATE`, value).Scan(&userID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", fmt.Errorf("lock user's sessions: %w", err)
	}
	return userID, nil
}

// endSessions signs the user out everywhere except on the kept devices: it
// deletes the other devices and refresh tokens, and returns the IDs of those
// devices. Their access and media tokens outlive this, so the caller must
// block them. Both tables count, because either can have a device the other
// lacks: federation stores no device, and stale web devices are pruned while
// their token still works. Call it with the session lock held.
func endSessions(ctx context.Context, tx pgx.Tx, userID string, keepDeviceIDs ...string) ([]string, error) {
	if keepDeviceIDs == nil {
		keepDeviceIDs = []string{} // a NULL array would match no device at all
	}
	rows, err := tx.Query(ctx,
		`WITH tokens AS (DELETE FROM refresh_tokens WHERE user_id = $1 AND device_id != ALL($2) RETURNING device_id),
		      gone AS (DELETE FROM devices WHERE user_id = $1 AND id != ALL($2) RETURNING id)
		 SELECT device_id FROM tokens WHERE device_id != '' UNION SELECT id FROM gone`,
		userID, keepDeviceIDs,
	)
	if err != nil {
		return nil, fmt.Errorf("end sessions: %w", err)
	}
	ended, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, fmt.Errorf("end sessions: %w", err)
	}
	return ended, nil
}

func (s *AuthStore) CreateSession(ctx context.Context, device *models.Device, authKeyHash, tokenHash string, expiresAt time.Time) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	return withSessionLock(ctx, s.pool, userByID, device.UserID, func(tx pgx.Tx, userID string) error {
		var current bool
		if err := tx.QueryRow(ctx,
			`SELECT EXISTS(SELECT 1 FROM user_auth WHERE user_id = $1 AND auth_key_hash = $2)`,
			userID, authKeyHash,
		).Scan(&current); err != nil {
			return fmt.Errorf("check credentials: %w", err)
		}
		if !current {
			return ErrCredentialsChanged
		}
		if err := upsertDevice(ctx, tx, device); err != nil {
			return err
		}
		return insertRefreshToken(ctx, tx, tokenHash, userID, device.ID, expiresAt)
	})
}

func (s *AuthStore) StoreRefreshToken(ctx context.Context, tokenHash, userID, deviceID string, expiresAt time.Time) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	return insertRefreshToken(ctx, s.pool, tokenHash, userID, deviceID, expiresAt)
}

func insertRefreshToken(ctx context.Context, db execer, tokenHash, userID, deviceID string, expiresAt time.Time) error {
	_, err := db.Exec(ctx,
		`INSERT INTO refresh_tokens (token_hash, user_id, device_id, expires_at)
		 VALUES ($1, $2, $3, $4)`,
		tokenHash, userID, deviceID, expiresAt,
	)
	if err != nil {
		return fmt.Errorf("insert refresh token: %w", err)
	}
	return nil
}

func (s *AuthStore) DeleteRefreshTokensByUser(ctx context.Context, userID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	err := withSessionLock(ctx, s.pool, userByID, userID, func(tx pgx.Tx, _ string) error {
		_, err := tx.Exec(ctx, `DELETE FROM refresh_tokens WHERE user_id = $1`, userID)
		return err
	})
	if err != nil {
		return fmt.Errorf("delete refresh tokens: %w", err)
	}
	return nil
}

func (s *AuthStore) RotateRefreshToken(ctx context.Context, oldHash, newHash string, expiresAt time.Time) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	// One transaction: if anything fails, the old token is still there. Of two
	// concurrent rotations the second waits for the first and then finds no row.
	return withSessionLock(ctx, s.pool, userByRefreshToken, oldHash, func(tx pgx.Tx, _ string) error {
		tag, err := tx.Exec(ctx,
			`WITH used AS (
			     DELETE FROM refresh_tokens WHERE token_hash = $1 AND expires_at > NOW()
			     RETURNING user_id, device_id
			 )
			 INSERT INTO refresh_tokens (token_hash, user_id, device_id, expires_at)
			 SELECT $2, user_id, device_id, $3 FROM used`,
			oldHash, newHash, expiresAt,
		)
		if err != nil {
			return fmt.Errorf("rotate refresh token: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return fmt.Errorf("refresh token %w", ErrNotFound)
		}
		return nil
	})
}

func (s *AuthStore) GetKeyBundle(ctx context.Context, userID string) (*models.EncryptedBundle, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var bundle models.EncryptedBundle
	err := s.pool.QueryRow(ctx,
		`SELECT encrypted_key_bundle, key_bundle_iv FROM user_auth WHERE user_id = $1`, userID,
	).Scan(&bundle.EncryptedKeyBundle, &bundle.KeyBundleIV)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("user not found")
		}
		return nil, fmt.Errorf("query key bundle: %w", err)
	}
	return &bundle, nil
}

func (s *AuthStore) ChangePassword(ctx context.Context, userID, oldAuthKeyHash, newAuthKeyHash string, newSalt []byte, newBundle models.EncryptedBundle, keepDeviceID string) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var ended []string
	err := withSessionLock(ctx, s.pool, userByID, userID, func(tx pgx.Tx, _ string) error {
		result, err := tx.Exec(ctx,
			`UPDATE user_auth
			 SET auth_key_hash = $2, salt = $3, encrypted_key_bundle = $4, key_bundle_iv = $5,
			     recovery_encrypted_key_bundle = $6, recovery_key_bundle_iv = $7,
			     recovery_verifier_hash = $8, updated_at = now()
			 WHERE user_id = $1 AND auth_key_hash = $9`,
			userID, newAuthKeyHash, newSalt,
			newBundle.EncryptedKeyBundle, newBundle.KeyBundleIV,
			newBundle.RecoveryEncryptedKeyBundle, newBundle.RecoveryKeyBundleIV,
			newBundle.RecoveryVerifierHash,
			oldAuthKeyHash,
		)
		if err != nil {
			return err
		}
		if result.RowsAffected() == 0 {
			return ErrCredentialsChanged
		}
		if newAuthKeyHash == oldAuthKeyHash {
			return nil // same password, new recovery phrase
		}
		ended, err = endSessions(ctx, tx, userID, keepDeviceID)
		return err
	})
	if err != nil {
		return nil, fmt.Errorf("change password: %w", err)
	}
	return ended, nil
}

// GetRecoveryBundle returns ErrNotFound when the email has no account or the
// account has no recovery bundle.
func (s *AuthStore) GetRecoveryBundle(ctx context.Context, email string) ([]byte, []byte, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var recoveryBundle, recoveryIV []byte
	err := s.pool.QueryRow(ctx,
		`SELECT a.recovery_encrypted_key_bundle, a.recovery_key_bundle_iv
		 FROM user_auth a JOIN users u ON u.id = a.user_id
		 WHERE u.email = $1`, email,
	).Scan(&recoveryBundle, &recoveryIV)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil, fmt.Errorf("user %w", ErrNotFound)
		}
		return nil, nil, fmt.Errorf("query recovery bundle: %w", err)
	}
	if recoveryBundle == nil {
		return nil, nil, fmt.Errorf("recovery bundle %w", ErrNotFound)
	}
	return recoveryBundle, recoveryIV, nil
}

// ErrInvalidRecoveryProof is returned when the recovery verifier does not match.
var ErrInvalidRecoveryProof = errors.New("invalid recovery proof")

// ErrCredentialsChanged is returned when the password a sign-in or a password
// change was checked against has since been replaced.
var ErrCredentialsChanged = errors.New("credentials changed")

func (s *AuthStore) RecoverAccount(ctx context.Context, email, newAuthKeyHash string, newSalt []byte, newBundle models.EncryptedBundle, verifyVerifier func(storedHash []byte) bool, excludeDeviceIDs ...string) (string, []string, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tx, err := s.pool.BeginTx(ctx, sessionTx)
	if err != nil {
		return "", nil, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	userID, err := lockSessions(ctx, tx, userByEmail, email)
	if err != nil {
		return "", nil, err
	}

	// Verify recovery proof inside the transaction with FOR UPDATE to prevent races.
	var storedHash []byte
	err = tx.QueryRow(ctx,
		`SELECT recovery_verifier_hash FROM user_auth WHERE user_id = $1 FOR UPDATE`, userID,
	).Scan(&storedHash)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", nil, fmt.Errorf("user not found")
		}
		return "", nil, fmt.Errorf("query recovery verifier: %w", err)
	}
	if !verifyVerifier(storedHash) {
		return "", nil, ErrInvalidRecoveryProof
	}

	// Update credentials and key bundle.
	_, err = tx.Exec(ctx,
		`UPDATE user_auth SET
		     auth_key_hash = $2, salt = $3,
		     encrypted_key_bundle = $4, key_bundle_iv = $5,
		     recovery_encrypted_key_bundle = $6, recovery_key_bundle_iv = $7,
		     recovery_verifier_hash = $8,
		     updated_at = now()
		 WHERE user_id = $1`,
		userID, newAuthKeyHash, newSalt,
		newBundle.EncryptedKeyBundle, newBundle.KeyBundleIV,
		newBundle.RecoveryEncryptedKeyBundle, newBundle.RecoveryKeyBundleIV,
		newBundle.RecoveryVerifierHash,
	)
	if err != nil {
		return "", nil, fmt.Errorf("recover account: %w", err)
	}

	endedDevices, err := endSessions(ctx, tx, userID, excludeDeviceIDs...)
	if err != nil {
		return "", nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return "", nil, fmt.Errorf("commit recovery tx: %w", err)
	}

	slog.Info("account recovered",
		"user_id", userID,
		"action", "account_recovery",
		"email", email,
	)

	return userID, endedDevices, nil
}
