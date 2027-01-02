package store

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
)

// ChatStore implements ChatStorer using PostgreSQL.
type ChatStore struct {
	pool *pgxpool.Pool
}

// NewChatStore creates a new ChatStore backed by a pgxpool.Pool.
func NewChatStore(pool *pgxpool.Pool) *ChatStore {
	return &ChatStore{pool: pool}
}

func (s *ChatStore) CreateServer(ctx context.Context, name, ownerID string, iconURL *string, defaultChannelPrivacy bool) (*models.Server, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	now := time.Now()
	serverID := models.NewID()
	channelID := models.NewID()

	_, err = tx.Exec(ctx,
		`INSERT INTO servers (id, name, icon_url, owner_id, created_at, default_channel_privacy) VALUES ($1, $2, $3, $4, $5, $6)`,
		serverID, name, iconURL, ownerID, now, defaultChannelPrivacy,
	)
	if err != nil {
		return nil, fmt.Errorf("insert server: %w", err)
	}

	_, err = tx.Exec(ctx,
		`INSERT INTO members (user_id, server_id, joined_at) VALUES ($1, $2, $3)`,
		ownerID, serverID, now,
	)
	if err != nil {
		return nil, fmt.Errorf("insert member: %w", err)
	}

	// Create @everyone role (id = serverID, position 0, default permissions).
	_, err = tx.Exec(ctx,
		`INSERT INTO roles (id, server_id, name, permissions, color, position, created_at)
		 VALUES ($1, $1, '@everyone', $2, 0, 0, $3)`,
		serverID, permissions.DefaultEveryonePermissions, now,
	)
	if err != nil {
		return nil, fmt.Errorf("insert everyone role: %w", err)
	}

	_, err = tx.Exec(ctx,
		`INSERT INTO channels (id, server_id, name, type, position, is_private, channel_group_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, NULL, $7)`,
		channelID, serverID, "general", 1, 0, false, now,
	)
	if err != nil {
		return nil, fmt.Errorf("insert default channel: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("commit tx: %w", err)
	}

	return &models.Server{
		ID:                    serverID,
		Name:                  name,
		IconURL:               iconURL,
		OwnerID:               ownerID,
		CreatedAt:             now,
		DefaultChannelPrivacy: defaultChannelPrivacy,
	}, nil
}

func (s *ChatStore) GetServer(ctx context.Context, serverID string) (*models.Server, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	srv, err := scanServer(s.pool.QueryRow(ctx, `SELECT `+serverColumns+` FROM servers WHERE id = $1`, serverID))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("server not found")
		}
		return nil, fmt.Errorf("query server: %w", err)
	}
	return srv, nil
}

const serverColumns = `id, name, icon_url, owner_id, created_at, welcome_message, rules, onboarding_enabled, rules_required, default_channel_privacy, banner_url`

// scanServer reads a row of serverColumns.
func scanServer(row pgx.Row) (*models.Server, error) {
	var srv models.Server
	if err := row.Scan(&srv.ID, &srv.Name, &srv.IconURL, &srv.OwnerID, &srv.CreatedAt,
		&srv.WelcomeMessage, &srv.Rules, &srv.OnboardingEnabled, &srv.RulesRequired, &srv.DefaultChannelPrivacy, &srv.BannerURL); err != nil {
		return nil, err
	}
	return &srv, nil
}

func (s *ChatStore) ListServers(ctx context.Context, userID string) ([]*models.Server, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT `+serverColumns+`
		 FROM servers
		 WHERE id IN (SELECT server_id FROM members WHERE user_id = $1)
		 ORDER BY created_at`, userID,
	)
	if err != nil {
		return nil, fmt.Errorf("query servers: %w", err)
	}
	defer rows.Close()

	var servers []*models.Server
	for rows.Next() {
		srv, err := scanServer(rows)
		if err != nil {
			return nil, fmt.Errorf("scan server: %w", err)
		}
		servers = append(servers, srv)
	}
	return servers, nil
}

func (s *ChatStore) ListAllServers(ctx context.Context) ([]*models.Server, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT `+serverColumns+`
		 FROM servers
		 ORDER BY created_at`)
	if err != nil {
		return nil, fmt.Errorf("query all servers: %w", err)
	}
	defer rows.Close()

	var servers []*models.Server
	for rows.Next() {
		srv, err := scanServer(rows)
		if err != nil {
			return nil, fmt.Errorf("scan server: %w", err)
		}
		servers = append(servers, srv)
	}
	return servers, nil
}

func (s *ChatStore) CreateChannel(ctx context.Context, serverID, name string, channelType int, isPrivate bool, channelGroupID string) (*models.Channel, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	channelID := models.NewID()
	now := time.Now()

	var groupID *string
	if channelGroupID != "" {
		groupID = &channelGroupID
	}

	permSynced := groupID != nil

	var ch models.Channel
	err := s.pool.QueryRow(ctx,
		`INSERT INTO channels (id, server_id, name, type, position, is_private, channel_group_id, permissions_synced, created_at)
		 SELECT $1, $2, $3, $4, COALESCE(MAX(position), -1) + 1, $5, $6, $7, $8
		 FROM channels WHERE server_id = $9
		 RETURNING id, server_id, name, type, position, is_private, COALESCE(channel_group_id, ''), dm_status, COALESCE(dm_initiator_id, ''), content_warning, COALESCE(voice_text_channel_id, ''), permissions_synced, created_at`,
		channelID, serverID, name, channelType, isPrivate, groupID, permSynced, now, serverID,
	).Scan(&ch.ID, &ch.ServerID, &ch.Name, &ch.Type, &ch.Position, &ch.IsPrivate, &ch.ChannelGroupID, &ch.DMStatus, &ch.DMInitiatorID, &ch.ContentWarning, &ch.VoiceTextChannelID, &ch.PermissionsSynced, &ch.CreatedAt)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			return nil, fmt.Errorf("channel %w", ErrAlreadyExists)
		}
		return nil, fmt.Errorf("insert channel: %w", err)
	}

	return &ch, nil
}

func (s *ChatStore) GetChannel(ctx context.Context, channelID string) (*models.Channel, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var ch models.Channel
	err := s.pool.QueryRow(ctx,
		`SELECT id, COALESCE(server_id, ''), name, type, topic, position, is_private, slow_mode_seconds, is_default, COALESCE(channel_group_id, ''), dm_status, COALESCE(dm_initiator_id, ''), content_warning, COALESCE(voice_text_channel_id, ''), permissions_synced, created_at FROM channels WHERE id = $1`, channelID,
	).Scan(&ch.ID, &ch.ServerID, &ch.Name, &ch.Type, &ch.Topic, &ch.Position, &ch.IsPrivate, &ch.SlowModeSeconds, &ch.IsDefault, &ch.ChannelGroupID, &ch.DMStatus, &ch.DMInitiatorID, &ch.ContentWarning, &ch.VoiceTextChannelID, &ch.PermissionsSynced, &ch.CreatedAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("channel %w", ErrNotFound)
		}
		return nil, fmt.Errorf("query channel: %w", err)
	}
	return &ch, nil
}

// ListChannels returns the server's channels that the user has channel access to
// (see ChannelPermissionStore), the same ones the gateway sends them events for.
func (s *ChatStore) ListChannels(ctx context.Context, serverID, userID string) ([]*models.Channel, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	access, _, err := (&ChannelPermissionStore{pool: s.pool}).AccessibleChannels(ctx, []string{userID}, serverID)
	if err != nil {
		return nil, fmt.Errorf("resolve channel access: %w", err)
	}

	rows, err := s.pool.Query(ctx,
		`SELECT c.id, COALESCE(c.server_id, ''), c.name, c.type, c.topic, c.position, c.is_private, c.slow_mode_seconds, c.is_default, COALESCE(c.channel_group_id, ''), c.dm_status, COALESCE(c.dm_initiator_id, ''), c.content_warning, COALESCE(c.voice_text_channel_id, ''), c.permissions_synced, c.created_at
		 FROM channels c
		 WHERE c.server_id = $1 AND c.id = ANY($2)
		 ORDER BY c.position`, serverID, slices.Collect(maps.Keys(access[userID])),
	)
	if err != nil {
		return nil, fmt.Errorf("query channels: %w", err)
	}
	defer rows.Close()

	var channels []*models.Channel
	for rows.Next() {
		var ch models.Channel
		if err := rows.Scan(&ch.ID, &ch.ServerID, &ch.Name, &ch.Type, &ch.Topic, &ch.Position, &ch.IsPrivate, &ch.SlowModeSeconds, &ch.IsDefault, &ch.ChannelGroupID, &ch.DMStatus, &ch.DMInitiatorID, &ch.ContentWarning, &ch.VoiceTextChannelID, &ch.PermissionsSynced, &ch.CreatedAt); err != nil {
			return nil, fmt.Errorf("scan channel: %w", err)
		}
		channels = append(channels, &ch)
	}
	return channels, rows.Err()
}

// lockChannels locks the channels where matches, with one argument, for an
// update. A transaction that updates more than one channel takes them through
// this first, so that two never wait on each other: the order is by ID, which
// doesn't change, unlike a channel's position. Updating a voice channel counts,
// since its text chat follows it (migration 1776600000_voice_text_access).
//
// NO KEY, so that writing an override or a member, which locks the voice
// channel's key and then the chat's, doesn't have to wait.
func lockChannels(ctx context.Context, tx pgx.Tx, where, arg string) error {
	if _, err := tx.Exec(ctx, `SELECT 1 FROM channels WHERE `+where+` ORDER BY id FOR NO KEY UPDATE`, arg); err != nil {
		return fmt.Errorf("lock channels: %w", err)
	}
	return nil
}

// lockWithTextChat is lockChannels for a channel and, if it is a voice
// channel, its text chat.
func lockWithTextChat(ctx context.Context, tx pgx.Tx, channelID string) error {
	return lockChannels(ctx, tx, `id = $1 OR id = (SELECT voice_text_channel_id FROM channels WHERE id = $1)`, channelID)
}

// notTextChat leaves out the text chats of voice channels from the channels c.
// Writes to access rows go to the voice channel and reach the chat from there,
// always in that order; a statement that covered both could meet the chat
// first and deadlock with one that didn't.
const notTextChat = `NOT EXISTS (SELECT 1 FROM channels v WHERE v.voice_text_channel_id = c.id)`

func (s *ChatStore) UpdateChannel(ctx context.Context, channelID string, name, topic *string, position *int, isPrivate *bool, slowModeSeconds *int, isDefault *bool, channelGroupID, contentWarning *string) (*models.Channel, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	// Build dynamic SET clause from non-nil fields.
	setClauses := []string{}
	args := []any{}
	argIdx := 1

	if name != nil {
		setClauses = append(setClauses, fmt.Sprintf("name = $%d", argIdx))
		args = append(args, *name)
		argIdx++
	}
	if topic != nil {
		setClauses = append(setClauses, fmt.Sprintf("topic = $%d", argIdx))
		args = append(args, *topic)
		argIdx++
	}
	if position != nil {
		setClauses = append(setClauses, fmt.Sprintf("position = $%d", argIdx))
		args = append(args, *position)
		argIdx++
	}
	if isPrivate != nil {
		setClauses = append(setClauses, fmt.Sprintf("is_private = $%d", argIdx))
		args = append(args, *isPrivate)
		argIdx++
	}
	if slowModeSeconds != nil {
		setClauses = append(setClauses, fmt.Sprintf("slow_mode_seconds = $%d", argIdx))
		args = append(args, *slowModeSeconds)
		argIdx++
	}
	if isDefault != nil {
		setClauses = append(setClauses, fmt.Sprintf("is_default = $%d", argIdx))
		args = append(args, *isDefault)
		argIdx++
	}
	if channelGroupID != nil {
		if *channelGroupID == "" {
			setClauses = append(setClauses, fmt.Sprintf("channel_group_id = NULL"))
		} else {
			setClauses = append(setClauses, fmt.Sprintf("channel_group_id = $%d", argIdx))
			args = append(args, *channelGroupID)
			argIdx++
		}
	}
	if contentWarning != nil {
		setClauses = append(setClauses, fmt.Sprintf("content_warning = $%d", argIdx))
		args = append(args, *contentWarning)
		argIdx++
	}

	if len(setClauses) == 0 {
		// Nothing to update, just return the current channel.
		return s.GetChannel(ctx, channelID)
	}

	query := fmt.Sprintf(
		"UPDATE channels SET %s WHERE id = $%d RETURNING id, COALESCE(server_id, ''), name, type, topic, position, is_private, slow_mode_seconds, is_default, COALESCE(channel_group_id, ''), dm_status, COALESCE(dm_initiator_id, ''), content_warning, COALESCE(voice_text_channel_id, ''), permissions_synced, created_at",
		strings.Join(setClauses, ", "),
		argIdx,
	)
	args = append(args, channelID)

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)
	if err := lockWithTextChat(ctx, tx, channelID); err != nil {
		return nil, err
	}

	var ch models.Channel
	err = tx.QueryRow(ctx, query, args...).Scan(
		&ch.ID, &ch.ServerID, &ch.Name, &ch.Type, &ch.Topic, &ch.Position, &ch.IsPrivate, &ch.SlowModeSeconds, &ch.IsDefault, &ch.ChannelGroupID, &ch.DMStatus, &ch.DMInitiatorID, &ch.ContentWarning, &ch.VoiceTextChannelID, &ch.PermissionsSynced, &ch.CreatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("channel not found")
		}
		return nil, fmt.Errorf("update channel: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("commit tx: %w", err)
	}
	return &ch, nil
}

// UpdateChannelPrivacy atomically updates the channel and manages the ViewChannel
// permission override on @everyone within a single transaction. A channel made
// private gets memberID, if set, as a member in the same transaction.
func (s *ChatStore) UpdateChannelPrivacy(ctx context.Context, channelID string, name, topic *string, position *int, isPrivate *bool, slowModeSeconds *int, isDefault *bool, channelGroupID, contentWarning *string, oldIsPrivate bool, everyoneRoleID string, viewChannelPerm int64, memberID string) (*models.Channel, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	// Build dynamic SET clause from non-nil fields.
	setClauses := []string{}
	args := []any{}
	argIdx := 1

	if name != nil {
		setClauses = append(setClauses, fmt.Sprintf("name = $%d", argIdx))
		args = append(args, *name)
		argIdx++
	}
	if topic != nil {
		setClauses = append(setClauses, fmt.Sprintf("topic = $%d", argIdx))
		args = append(args, *topic)
		argIdx++
	}
	if position != nil {
		setClauses = append(setClauses, fmt.Sprintf("position = $%d", argIdx))
		args = append(args, *position)
		argIdx++
	}
	if isPrivate != nil {
		setClauses = append(setClauses, fmt.Sprintf("is_private = $%d", argIdx))
		args = append(args, *isPrivate)
		argIdx++
	}
	if slowModeSeconds != nil {
		setClauses = append(setClauses, fmt.Sprintf("slow_mode_seconds = $%d", argIdx))
		args = append(args, *slowModeSeconds)
		argIdx++
	}
	if isDefault != nil {
		setClauses = append(setClauses, fmt.Sprintf("is_default = $%d", argIdx))
		args = append(args, *isDefault)
		argIdx++
	}
	if channelGroupID != nil {
		if *channelGroupID == "" {
			setClauses = append(setClauses, "channel_group_id = NULL")
		} else {
			setClauses = append(setClauses, fmt.Sprintf("channel_group_id = $%d", argIdx))
			args = append(args, *channelGroupID)
			argIdx++
		}
	}
	if contentWarning != nil {
		setClauses = append(setClauses, fmt.Sprintf("content_warning = $%d", argIdx))
		args = append(args, *contentWarning)
		argIdx++
	}

	if len(setClauses) == 0 {
		return s.GetChannel(ctx, channelID)
	}

	query := fmt.Sprintf(
		"UPDATE channels SET %s WHERE id = $%d RETURNING id, COALESCE(server_id, ''), name, type, topic, position, is_private, slow_mode_seconds, is_default, COALESCE(channel_group_id, ''), dm_status, COALESCE(dm_initiator_id, ''), content_warning, COALESCE(voice_text_channel_id, ''), permissions_synced, created_at",
		strings.Join(setClauses, ", "),
		argIdx,
	)
	args = append(args, channelID)

	if err := lockWithTextChat(ctx, tx, channelID); err != nil {
		return nil, err
	}

	var ch models.Channel
	err = tx.QueryRow(ctx, query, args...).Scan(
		&ch.ID, &ch.ServerID, &ch.Name, &ch.Type, &ch.Topic, &ch.Position, &ch.IsPrivate, &ch.SlowModeSeconds, &ch.IsDefault, &ch.ChannelGroupID, &ch.DMStatus, &ch.DMInitiatorID, &ch.ContentWarning, &ch.VoiceTextChannelID, &ch.PermissionsSynced, &ch.CreatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("channel not found")
		}
		return nil, fmt.Errorf("update channel: %w", err)
	}

	// Manage ViewChannel override on @everyone when privacy actually changed.
	if isPrivate != nil && *isPrivate != oldIsPrivate {
		if *isPrivate {
			// Public -> private: upsert ViewChannel deny on @everyone.
			overrideID := models.NewID()
			_, err = tx.Exec(ctx,
				`INSERT INTO permission_overrides (id, channel_id, role_id, allow, deny)
				 VALUES ($1, $2, $3, 0, $4)
				 ON CONFLICT (channel_id, role_id) WHERE channel_id IS NOT NULL
				   DO UPDATE SET deny = EXCLUDED.deny`,
				overrideID, channelID, everyoneRoleID, viewChannelPerm,
			)
			if err != nil {
				return nil, fmt.Errorf("set ViewChannel deny override: %w", err)
			}
			if memberID != "" {
				_, err = tx.Exec(ctx,
					`INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2)
					 ON CONFLICT (channel_id, user_id) DO NOTHING`,
					channelID, memberID,
				)
				if err != nil {
					return nil, fmt.Errorf("add channel member: %w", err)
				}
			}
		} else {
			// Private -> public: remove ViewChannel deny on @everyone.
			_, err = tx.Exec(ctx,
				`DELETE FROM permission_overrides
				 WHERE (channel_group_id = $1 OR channel_id = $1) AND role_id = $2`,
				channelID, everyoneRoleID,
			)
			if err != nil {
				return nil, fmt.Errorf("remove ViewChannel deny override: %w", err)
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("commit tx: %w", err)
	}
	return &ch, nil
}

func (s *ChatStore) DeleteChannel(ctx context.Context, channelID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	result, err := s.pool.Exec(ctx, `DELETE FROM channels WHERE id = $1`, channelID)
	if err != nil {
		return fmt.Errorf("delete channel: %w", err)
	}
	if result.RowsAffected() == 0 {
		return fmt.Errorf("channel not found")
	}
	return nil
}

func (s *ChatStore) CreateVoiceChannelWithCompanion(ctx context.Context, serverID, name string, isPrivate bool, channelGroupID string) (*models.Channel, *models.Channel, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, nil, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	voiceID := models.NewID()
	textID := models.NewID()
	now := time.Now()

	var groupID *string
	if channelGroupID != "" {
		groupID = &channelGroupID
	}
	permSynced := groupID != nil

	// Create the companion text channel FIRST so the FK reference from the voice
	// channel is valid (PostgreSQL checks FK constraints at statement time).
	var textCh models.Channel
	err = tx.QueryRow(ctx,
		`INSERT INTO channels (id, server_id, name, type, position, is_private, channel_group_id, permissions_synced, created_at)
		 SELECT $1, $2, $3, 1, COALESCE(MAX(position), -1) + 1, $4, $5, $6, $7
		 FROM channels WHERE server_id = $8
		 RETURNING id, server_id, name, type, position, is_private, COALESCE(channel_group_id, ''), dm_status, COALESCE(dm_initiator_id, ''), COALESCE(voice_text_channel_id, ''), permissions_synced, created_at`,
		textID, serverID, name, isPrivate, groupID, permSynced, now, serverID,
	).Scan(&textCh.ID, &textCh.ServerID, &textCh.Name, &textCh.Type, &textCh.Position, &textCh.IsPrivate, &textCh.ChannelGroupID, &textCh.DMStatus, &textCh.DMInitiatorID, &textCh.VoiceTextChannelID, &textCh.PermissionsSynced, &textCh.CreatedAt)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			return nil, nil, fmt.Errorf("channel %w", ErrAlreadyExists)
		}
		return nil, nil, fmt.Errorf("insert companion text channel: %w", err)
	}

	// Create the voice channel with FK reference to the companion.
	var voiceCh models.Channel
	err = tx.QueryRow(ctx,
		`INSERT INTO channels (id, server_id, name, type, position, is_private, channel_group_id, voice_text_channel_id, permissions_synced, created_at)
		 VALUES ($1, $2, $3, 2, $4, $5, $6, $7, $8, $9)
		 RETURNING id, server_id, name, type, position, is_private, COALESCE(channel_group_id, ''), dm_status, COALESCE(dm_initiator_id, ''), COALESCE(voice_text_channel_id, ''), permissions_synced, created_at`,
		voiceID, serverID, name, textCh.Position, isPrivate, groupID, textID, permSynced, now,
	).Scan(&voiceCh.ID, &voiceCh.ServerID, &voiceCh.Name, &voiceCh.Type, &voiceCh.Position, &voiceCh.IsPrivate, &voiceCh.ChannelGroupID, &voiceCh.DMStatus, &voiceCh.DMInitiatorID, &voiceCh.VoiceTextChannelID, &voiceCh.PermissionsSynced, &voiceCh.CreatedAt)
	if err != nil {
		return nil, nil, fmt.Errorf("insert voice channel: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, nil, fmt.Errorf("commit tx: %w", err)
	}
	return &voiceCh, &textCh, nil
}

func (s *ChatStore) DeleteChannelWithCompanion(ctx context.Context, voiceChannelID, companionChannelID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	if err := lockWithTextChat(ctx, tx, voiceChannelID); err != nil {
		return err
	}

	// The voice channel first, in the order writes to its overrides and
	// members lock the two.
	result, err := tx.Exec(ctx, `DELETE FROM channels WHERE id = $1`, voiceChannelID)
	if err != nil {
		return fmt.Errorf("delete voice channel: %w", err)
	}
	if result.RowsAffected() == 0 {
		return fmt.Errorf("voice channel not found")
	}

	if _, err := tx.Exec(ctx, `DELETE FROM channels WHERE id = $1`, companionChannelID); err != nil {
		return fmt.Errorf("delete companion channel: %w", err)
	}

	return tx.Commit(ctx)
}

func (s *ChatStore) IsVoiceTextCompanion(ctx context.Context, channelID string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var exists bool
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM channels WHERE voice_text_channel_id = $1)`, channelID,
	).Scan(&exists)
	if err != nil {
		return false, fmt.Errorf("check voice text companion: %w", err)
	}
	return exists, nil
}

// UpdateCompanionChannel copies a voice channel's name and topic to its
// companion text channel. What decides access to it follows on its own.
func (s *ChatStore) UpdateCompanionChannel(ctx context.Context, companionID string, name, topic *string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	setClauses := []string{}
	args := []any{}
	argIdx := 1

	if name != nil {
		setClauses = append(setClauses, fmt.Sprintf("name = $%d", argIdx))
		args = append(args, *name)
		argIdx++
	}
	if topic != nil {
		setClauses = append(setClauses, fmt.Sprintf("topic = $%d", argIdx))
		args = append(args, *topic)
		argIdx++
	}

	if len(setClauses) == 0 {
		return nil
	}

	query := fmt.Sprintf("UPDATE channels SET %s WHERE id = $%d", strings.Join(setClauses, ", "), argIdx)
	args = append(args, companionID)

	_, err := s.pool.Exec(ctx, query, args...)
	if err != nil {
		return fmt.Errorf("update companion channel: %w", err)
	}
	return nil
}

func (s *ChatStore) SetPermissionsSynced(ctx context.Context, channelID string, synced bool) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := lockWithTextChat(ctx, tx, channelID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE channels SET permissions_synced = $1, updated_at = now() WHERE id = $2`, synced, channelID)
		return err
	})
}

// SyncChannelToCategory atomically deletes all channel-level overrides and
// marks the channel as synced.
func (s *ChatStore) SyncChannelToCategory(ctx context.Context, channelID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	if err := lockWithTextChat(ctx, tx, channelID); err != nil {
		return err
	}

	// Delete all channel-level overrides.
	if _, err := tx.Exec(ctx, `DELETE FROM permission_overrides WHERE channel_id = $1`, channelID); err != nil {
		return fmt.Errorf("delete channel overrides: %w", err)
	}
	// Mark as synced.
	if _, err := tx.Exec(ctx, `UPDATE channels SET permissions_synced = true, updated_at = now() WHERE id = $1`, channelID); err != nil {
		return fmt.Errorf("set permissions synced: %w", err)
	}

	return tx.Commit(ctx)
}

// DeleteChannelGroupWithSnapshot atomically copies category overrides to all
// channels in the group, marks them as unsynced, and deletes the group.
func (s *ChatStore) DeleteChannelGroupWithSnapshot(ctx context.Context, channelGroupID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	// The category, then its channels, as MoveChannel does.
	if _, err := tx.Exec(ctx, `SELECT 1 FROM channel_groups WHERE id = $1 FOR UPDATE`, channelGroupID); err != nil {
		return fmt.Errorf("lock channel group: %w", err)
	}
	if err := lockChannels(ctx, tx, `channel_group_id = $1`, channelGroupID); err != nil {
		return err
	}

	// Copy category overrides to all channels in the group.
	_, err = tx.Exec(ctx,
		`INSERT INTO permission_overrides (id, channel_id, role_id, user_id, allow, deny)
		 SELECT gen_random_uuid(), c.id, po.role_id, po.user_id, po.allow, po.deny
		 FROM permission_overrides po
		 JOIN channels c ON c.channel_group_id = $1
		 WHERE po.channel_group_id = $1 AND `+notTextChat+`
		 ON CONFLICT DO NOTHING`,
		channelGroupID,
	)
	if err != nil {
		return fmt.Errorf("copy category overrides: %w", err)
	}

	// Mark all channels in the group as unsynced.
	_, err = tx.Exec(ctx,
		`UPDATE channels SET permissions_synced = false WHERE channel_group_id = $1`,
		channelGroupID,
	)
	if err != nil {
		return fmt.Errorf("unsync channels: %w", err)
	}

	// Delete the channel group.
	result, err := tx.Exec(ctx, `DELETE FROM channel_groups WHERE id = $1`, channelGroupID)
	if err != nil {
		return fmt.Errorf("delete channel group: %w", err)
	}
	if result.RowsAffected() == 0 {
		return fmt.Errorf("channel group %w", ErrNotFound)
	}

	return tx.Commit(ctx)
}

func (s *ChatStore) AddMember(ctx context.Context, userID, serverID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx,
		`INSERT INTO members (user_id, server_id, joined_at) VALUES ($1, $2, $3)
		 ON CONFLICT (user_id, server_id) DO NOTHING`,
		userID, serverID, time.Now(),
	)
	if err != nil {
		return fmt.Errorf("insert member: %w", err)
	}
	return nil
}

// RemoveMember removes the user from the server together with its private
// channel memberships, channel key envelopes and what its user permission
// overrides allow there, in one transaction, so a user who leaves (or is kicked)
// keeps no access to come back to.
func (s *ChatStore) RemoveMember(ctx context.Context, userID, serverID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	if _, err := tx.Exec(ctx,
		`DELETE FROM members WHERE user_id = $1 AND server_id = $2`,
		userID, serverID,
	); err != nil {
		return fmt.Errorf("delete member: %w", err)
	}
	if err := refuseOwner(ctx, tx, userID, serverID); err != nil {
		return err
	}
	if err := removeChannelAccess(ctx, tx, userID, serverID); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (s *ChatStore) IsMember(ctx context.Context, userID, serverID string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var exists bool
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM members WHERE user_id = $1 AND server_id = $2)`,
		userID, serverID,
	).Scan(&exists)
	if err != nil {
		return false, fmt.Errorf("check membership: %w", err)
	}
	return exists, nil
}

func (s *ChatStore) GetMemberCount(ctx context.Context, serverID string) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var count int
	err := s.pool.QueryRow(ctx,
		`SELECT COUNT(*) FROM members WHERE server_id = $1`, serverID,
	).Scan(&count)
	if err != nil {
		return 0, fmt.Errorf("count members: %w", err)
	}
	return count, nil
}

func (s *ChatStore) GetChannelAndCheckMembership(ctx context.Context, channelID, userID string) (*models.Channel, bool, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var ch models.Channel
	var isMember bool
	err := s.pool.QueryRow(ctx,
		`SELECT c.id, COALESCE(c.server_id, ''), c.name, c.type, c.topic, c.position, c.is_private, c.slow_mode_seconds, c.is_default, COALESCE(c.channel_group_id, ''), c.dm_status, COALESCE(c.dm_initiator_id, ''), c.content_warning, COALESCE(c.voice_text_channel_id, ''), c.permissions_synced, c.created_at,
		        CASE
		          WHEN c.type IN (3, 4) THEN EXISTS(SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.user_id = $2)
		          ELSE EXISTS(SELECT 1 FROM members m WHERE m.user_id = $2 AND m.server_id = c.server_id)
		        END
		 FROM channels c
		 WHERE c.id = $1`,
		channelID, userID,
	).Scan(&ch.ID, &ch.ServerID, &ch.Name, &ch.Type, &ch.Topic, &ch.Position, &ch.IsPrivate, &ch.SlowModeSeconds, &ch.IsDefault, &ch.ChannelGroupID, &ch.DMStatus, &ch.DMInitiatorID, &ch.ContentWarning, &ch.VoiceTextChannelID, &ch.PermissionsSynced, &ch.CreatedAt, &isMember)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, false, fmt.Errorf("channel not found")
		}
		return nil, false, fmt.Errorf("query channel membership: %w", err)
	}
	return &ch, isMember, nil
}

func (s *ChatStore) GetMember(ctx context.Context, userID, serverID string) (*models.Member, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var m models.Member
	err := s.pool.QueryRow(ctx,
		`SELECT m.user_id, m.server_id, m.joined_at, m.timed_out_until,
		        `+memberShownName+` AS nickname,
		        COALESCE(ARRAY_AGG(mr.role_id) FILTER (WHERE mr.role_id IS NOT NULL), '{}'),
		        m.onboarding_completed_at, m.rules_acknowledged_at
		 FROM members m
		 JOIN users u ON u.id = m.user_id
		 LEFT JOIN member_roles mr ON mr.user_id = m.user_id AND mr.server_id = m.server_id
		 WHERE m.user_id = $1 AND m.server_id = $2
		 GROUP BY m.user_id, m.server_id, m.joined_at, m.timed_out_until, m.nickname,
		          m.onboarding_completed_at, m.rules_acknowledged_at, u.display_name, u.username`,
		userID, serverID,
	).Scan(&m.UserID, &m.ServerID, &m.JoinedAt, &m.TimedOutUntil, &m.Nickname, &m.RoleIDs,
		&m.OnboardingCompletedAt, &m.RulesAcknowledgedAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("member not found")
		}
		return nil, fmt.Errorf("query member: %w", err)
	}
	return &m, nil
}

func (s *ChatStore) ListMembers(ctx context.Context, serverID string, after string, limit int) ([]*models.Member, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	if limit <= 0 || limit > 200 {
		limit = 200
	}

	rows, err := s.pool.Query(ctx,
		`SELECT m.user_id, m.server_id, m.joined_at, m.timed_out_until,
		        `+memberShownName+` AS nickname,
		        COALESCE(ARRAY_AGG(mr.role_id) FILTER (WHERE mr.role_id IS NOT NULL), '{}'),
		        m.onboarding_completed_at, m.rules_acknowledged_at
		 FROM members m
		 JOIN users u ON u.id = m.user_id
		 LEFT JOIN member_roles mr ON mr.user_id = m.user_id AND mr.server_id = m.server_id
		 WHERE m.server_id = $1 AND m.user_id > $2
		 GROUP BY m.user_id, m.server_id, m.joined_at, m.timed_out_until, m.nickname,
		          m.onboarding_completed_at, m.rules_acknowledged_at, u.display_name, u.username
		 ORDER BY m.user_id
		 LIMIT $3`,
		serverID, after, limit,
	)
	if err != nil {
		return nil, fmt.Errorf("query members: %w", err)
	}
	return scanMemberList(rows)
}

// scanMemberList reads ListMembers' and SearchMembers' rows.
func scanMemberList(rows pgx.Rows) ([]*models.Member, error) {
	defer rows.Close()
	var members []*models.Member
	for rows.Next() {
		var m models.Member
		if err := rows.Scan(&m.UserID, &m.ServerID, &m.JoinedAt, &m.TimedOutUntil, &m.Nickname, &m.RoleIDs,
			&m.OnboardingCompletedAt, &m.RulesAcknowledgedAt); err != nil {
			return nil, fmt.Errorf("scan member: %w", err)
		}
		members = append(members, &m)
	}
	return members, rows.Err()
}

// SearchMembers returns DefaultMemberSearchResults when asked for none, and
// never more than MaxMemberSearchResults.
const (
	DefaultMemberSearchResults = 25
	MaxMemberSearchResults     = 50
)

// memberShownName is the name a member is shown by: their nickname, else
// their display name, else their username. Needs members m and users u.
const memberShownName = `COALESCE(NULLIF(m.nickname, ''), NULLIF(u.display_name, ''), u.username, '')`

var likeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

// SearchMembers returns up to limit of a server's members whose nickname,
// display name or username contains query, ignoring case: those one of them
// begins with first, then by the name they are shown by. An empty query
// matches everyone. localOnly leaves out federated members.
func (s *ChatStore) SearchMembers(ctx context.Context, serverID, query string, limit int, localOnly bool) ([]*models.Member, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	if limit <= 0 {
		limit = DefaultMemberSearchResults
	}
	limit = min(limit, MaxMemberSearchResults)
	prefix := likeEscaper.Replace(query) + "%"

	// The roles subquery runs after the sort and limit, for the page only.
	rows, err := s.pool.Query(ctx,
		`SELECT m.user_id, m.server_id, m.joined_at, m.timed_out_until, n.shown,
		        ARRAY(SELECT mr.role_id FROM member_roles mr WHERE mr.user_id = m.user_id AND mr.server_id = m.server_id),
		        m.onboarding_completed_at, m.rules_acknowledged_at
		   FROM members m
		   JOIN users u ON u.id = m.user_id
		  CROSS JOIN LATERAL (SELECT `+memberShownName+` AS shown) n
		  WHERE m.server_id = $1 AND NOT (u.is_federated AND $4)
		    AND (m.nickname ILIKE '%' || $2 OR u.display_name ILIKE '%' || $2 OR u.username ILIKE '%' || $2)
		  ORDER BY COALESCE(m.nickname ILIKE $2 OR u.display_name ILIKE $2 OR u.username ILIKE $2, false) DESC,
		           lower(n.shown), m.user_id
		  LIMIT $3`,
		serverID, prefix, limit, localOnly,
	)
	if err != nil {
		return nil, fmt.Errorf("search members: %w", err)
	}
	return scanMemberList(rows)
}

// ListChannelAudienceUserIDs returns the server members with channel access
// (see ChannelPermissionStore.HasChannelAccess): the same users the gateway
// delivers the channel's live events to.
func (s *ChatStore) ListChannelAudienceUserIDs(ctx context.Context, channelID string) ([]string, error) {
	// One pass, so the channel, role and override lookups run once.
	members, err := (&ChannelPermissionStore{pool: s.pool}).channelAccess(ctx, channelID, accessQuery{limit: math.MaxInt32})
	if err != nil {
		return nil, fmt.Errorf("query channel audience: %w", err)
	}
	ids := make([]string, len(members))
	for i, m := range members {
		ids[i] = m.UserID
	}
	return ids, nil
}

// ListMemberRoleIDsForUser returns the role IDs the user holds in each server,
// keyed by server ID. Servers where they hold no role beyond @everyone are
// absent.
func (s *ChatStore) ListMemberRoleIDsForUser(ctx context.Context, userID string) (map[string][]string, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT server_id, role_id FROM member_roles WHERE user_id = $1`, userID,
	)
	if err != nil {
		return nil, fmt.Errorf("query member roles for user: %w", err)
	}
	defer rows.Close()

	out := make(map[string][]string)
	for rows.Next() {
		var serverID, roleID string
		if err := rows.Scan(&serverID, &roleID); err != nil {
			return nil, fmt.Errorf("scan member role: %w", err)
		}
		out[serverID] = append(out[serverID], roleID)
	}
	return out, rows.Err()
}

// ListUserIDsWithAnyRole returns which of userIDs hold at least one of roleIDs
// in serverID. Role IDs from another server match nothing.
func (s *ChatStore) ListUserIDsWithAnyRole(ctx context.Context, serverID string, roleIDs, userIDs []string) ([]string, error) {
	if len(roleIDs) == 0 || len(userIDs) == 0 {
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT DISTINCT user_id FROM member_roles
		 WHERE server_id = $1 AND role_id = ANY($2) AND user_id = ANY($3)`,
		serverID, roleIDs, userIDs,
	)
	if err != nil {
		return nil, fmt.Errorf("query users with roles: %w", err)
	}
	defer rows.Close()

	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("scan user with role: %w", err)
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func (s *ChatStore) ListMemberUserIDs(ctx context.Context, serverID string) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT user_id FROM members WHERE server_id = $1`, serverID,
	)
	if err != nil {
		return nil, fmt.Errorf("query member user IDs: %w", err)
	}
	defer rows.Close()

	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("scan member user ID: %w", err)
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// GetUserChannels returns the channels the user has channel access to, by the
// rule in ChannelPermissionStore.HasChannelAccess: DMs across a block
// included, unlike AccessibleChannels.
func (s *ChatStore) GetUserChannels(ctx context.Context, userID string) ([]string, error) {
	access, _, err := (&ChannelPermissionStore{pool: s.pool}).accessibleChannels(ctx, []string{userID}, "", false)
	if err != nil {
		return nil, err
	}
	return slices.Collect(maps.Keys(access[userID])), nil
}

func (s *ChatStore) AddChannelMember(ctx context.Context, channelID, userID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx,
		`INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2)
		 ON CONFLICT (channel_id, user_id) DO NOTHING`,
		channelID, userID,
	)
	if err != nil {
		return fmt.Errorf("insert channel member: %w", err)
	}
	return nil
}

func (s *ChatStore) RemoveChannelMember(ctx context.Context, channelID, userID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	_, err = tx.Exec(ctx,
		`DELETE FROM channel_members WHERE channel_id = $1 AND user_id = $2`,
		channelID, userID,
	)
	if err != nil {
		return fmt.Errorf("delete channel member: %w", err)
	}

	// Clean up key envelopes so removed users don't leave orphaned E2EE data,
	// nor for a private voice channel's text chat, which they also lost.
	_, err = tx.Exec(ctx,
		`DELETE FROM channel_key_envelopes
		 WHERE user_id = $2
		   AND (channel_id = $1 OR channel_id = (
		     SELECT voice_text_channel_id FROM channels WHERE id = $1 AND is_private))`,
		channelID, userID,
	)
	if err != nil {
		return fmt.Errorf("delete channel key envelopes: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit tx: %w", err)
	}
	return nil
}

func (s *ChatStore) ListChannelMembers(ctx context.Context, channelID string) ([]*models.Member, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	// Get channel's server_id first, then join with members to return full Member data.
	rows, err := s.pool.Query(ctx,
		`SELECT m.user_id, m.server_id, m.joined_at, m.timed_out_until,
		        `+memberShownName+` AS nickname,
		        COALESCE(ARRAY_AGG(mr.role_id) FILTER (WHERE mr.role_id IS NOT NULL), '{}'),
		        m.onboarding_completed_at, m.rules_acknowledged_at
		 FROM channel_members cm
		 JOIN channels c ON c.id = cm.channel_id
		 JOIN members m ON m.user_id = cm.user_id AND m.server_id = c.server_id
		 JOIN users u ON u.id = cm.user_id
		 LEFT JOIN member_roles mr ON mr.user_id = m.user_id AND mr.server_id = m.server_id
		 WHERE cm.channel_id = $1
		 GROUP BY m.user_id, m.server_id, m.joined_at, m.timed_out_until, m.nickname,
		          m.onboarding_completed_at, m.rules_acknowledged_at, u.display_name, u.username,
		          cm.added_at
		 ORDER BY cm.added_at`,
		channelID,
	)
	if err != nil {
		return nil, fmt.Errorf("query channel members: %w", err)
	}
	defer rows.Close()

	var members []*models.Member
	for rows.Next() {
		var m models.Member
		if err := rows.Scan(&m.UserID, &m.ServerID, &m.JoinedAt, &m.TimedOutUntil, &m.Nickname, &m.RoleIDs,
			&m.OnboardingCompletedAt, &m.RulesAcknowledgedAt); err != nil {
			return nil, fmt.Errorf("scan channel member: %w", err)
		}
		members = append(members, &m)
	}
	return members, rows.Err()
}

// ListChannelParticipantIDs returns just the user IDs for a channel's members.
// Unlike ListChannelMembers, this works for serverless channels (DMs, group DMs)
// because it queries channel_members directly without joining through the members table.
func (s *ChatStore) ListChannelParticipantIDs(ctx context.Context, channelID string) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT user_id FROM channel_members WHERE channel_id = $1 ORDER BY added_at`,
		channelID,
	)
	if err != nil {
		return nil, fmt.Errorf("query channel participant IDs: %w", err)
	}
	defer rows.Close()

	var userIDs []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("scan channel participant ID: %w", err)
		}
		userIDs = append(userIDs, id)
	}
	return userIDs, rows.Err()
}

// CountChannelMembers returns the number of members in a channel.
func (s *ChatStore) CountChannelMembers(ctx context.Context, channelID string) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var count int
	err := s.pool.QueryRow(ctx,
		`SELECT COUNT(*) FROM channel_members WHERE channel_id = $1`,
		channelID,
	).Scan(&count)
	if err != nil {
		return 0, fmt.Errorf("count channel members: %w", err)
	}
	return count, nil
}

func (s *ChatStore) IsChannelMember(ctx context.Context, channelID, userID string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var exists bool
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM channel_members WHERE channel_id = $1 AND user_id = $2)`,
		channelID, userID,
	).Scan(&exists)
	if err != nil {
		return false, fmt.Errorf("check channel membership: %w", err)
	}
	return exists, nil
}

// removeChannelAccess deletes the user's channel_members and
// channel_key_envelopes rows for the server's channels, and clears what the
// user's own permission overrides on its channels and categories allow.
func removeChannelAccess(ctx context.Context, tx pgx.Tx, userID, serverID string) error {
	if _, err := tx.Exec(ctx,
		`DELETE FROM channel_members cm
		 USING channels c
		 WHERE cm.channel_id = c.id AND c.server_id = $1 AND cm.user_id = $2
		   AND `+notTextChat,
		serverID, userID,
	); err != nil {
		return fmt.Errorf("remove channel members for server: %w", err)
	}
	if _, err := tx.Exec(ctx,
		`DELETE FROM channel_key_envelopes cke
		 USING channels c
		 WHERE cke.channel_id = c.id AND c.server_id = $1 AND cke.user_id = $2`,
		serverID, userID,
	); err != nil {
		return fmt.Errorf("remove key envelopes for server: %w", err)
	}
	// The user's overrides lose what they allow, so rejoining gives nothing
	// back; what they deny stays, so leaving doesn't lift a restriction. Text
	// chats follow their voice channel through the trigger (see notTextChat).
	const inServer = `user_id = $2
		 AND (channel_id IN (SELECT c.id FROM channels c WHERE c.server_id = $1 AND ` + notTextChat + `)
		   OR channel_group_id IN (SELECT id FROM channel_groups WHERE server_id = $1))`
	if _, err := tx.Exec(ctx,
		`DELETE FROM permission_overrides WHERE deny = 0 AND `+inServer,
		serverID, userID,
	); err != nil {
		return fmt.Errorf("remove permission overrides for server: %w", err)
	}
	if _, err := tx.Exec(ctx,
		`UPDATE permission_overrides SET allow = 0 WHERE allow <> 0 AND `+inServer,
		serverID, userID,
	); err != nil {
		return fmt.Errorf("clear permission override allows for server: %w", err)
	}
	return nil
}

func (s *ChatStore) SetMemberTimeout(ctx context.Context, serverID, userID string, timedOutUntil *time.Time) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	result, err := s.pool.Exec(ctx,
		`UPDATE members SET timed_out_until = $1 WHERE server_id = $2 AND user_id = $3`,
		timedOutUntil, serverID, userID,
	)
	if err != nil {
		return fmt.Errorf("set member timeout: %w", err)
	}
	if result.RowsAffected() == 0 {
		return fmt.Errorf("member not found")
	}
	return nil
}

func (s *ChatStore) SetMemberNickname(ctx context.Context, serverID, userID, nickname string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	result, err := s.pool.Exec(ctx,
		`UPDATE members SET nickname = $1 WHERE server_id = $2 AND user_id = $3`,
		nickname, serverID, userID,
	)
	if err != nil {
		return fmt.Errorf("set member nickname: %w", err)
	}
	if result.RowsAffected() == 0 {
		return fmt.Errorf("member not found")
	}
	return nil
}

func (s *ChatStore) ClearChannelMembers(ctx context.Context, channelID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx,
		`DELETE FROM channel_members WHERE channel_id = $1`, channelID,
	)
	if err != nil {
		return fmt.Errorf("clear channel members: %w", err)
	}
	return nil
}

// dmPairKey returns a deterministic key for a pair of user IDs, used to prevent
// duplicate DM channels between the same two users.
func dmPairKey(userID1, userID2 string) string {
	if userID1 < userID2 {
		return userID1 + ":" + userID2
	}
	return userID2 + ":" + userID1
}

func (s *ChatStore) CreateDMChannel(ctx context.Context, userID1, userID2, dmStatus, dmInitiatorID string) (*models.Channel, bool, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	pairKey := dmPairKey(userID1, userID2)

	// Try to find existing DM channel first (fast path, no transaction needed).
	var ch models.Channel
	err := s.pool.QueryRow(ctx,
		`SELECT id, COALESCE(server_id, ''), name, type, topic, position, is_private, dm_status, COALESCE(dm_initiator_id, ''), content_warning, COALESCE(voice_text_channel_id, ''), created_at
		 FROM channels WHERE dm_pair_key = $1`, pairKey,
	).Scan(&ch.ID, &ch.ServerID, &ch.Name, &ch.Type, &ch.Topic, &ch.Position, &ch.IsPrivate, &ch.DMStatus, &ch.DMInitiatorID, &ch.ContentWarning, &ch.VoiceTextChannelID, &ch.CreatedAt)
	if err == nil {
		return &ch, false, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return nil, false, fmt.Errorf("lookup dm channel: %w", err)
	}

	// Create new DM channel in a transaction.
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, false, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	channelID := models.NewID()
	now := time.Now()

	// INSERT ... ON CONFLICT handles the race where two users create simultaneously.
	var initiatorParam *string
	if dmInitiatorID != "" {
		initiatorParam = &dmInitiatorID
	}
	err = tx.QueryRow(ctx,
		`INSERT INTO channels (id, name, type, is_private, dm_pair_key, dm_status, dm_initiator_id, created_at)
		 VALUES ($1, 'dm', 3, true, $2, $3, $4, $5)
		 ON CONFLICT (dm_pair_key) WHERE dm_pair_key IS NOT NULL
		 DO UPDATE SET id = channels.id
		 RETURNING id, COALESCE(server_id, ''), name, type, topic, position, is_private, dm_status, COALESCE(dm_initiator_id, ''), content_warning, COALESCE(voice_text_channel_id, ''), created_at`,
		channelID, pairKey, dmStatus, initiatorParam, now,
	).Scan(&ch.ID, &ch.ServerID, &ch.Name, &ch.Type, &ch.Topic, &ch.Position, &ch.IsPrivate, &ch.DMStatus, &ch.DMInitiatorID, &ch.ContentWarning, &ch.VoiceTextChannelID, &ch.CreatedAt)
	if err != nil {
		return nil, false, fmt.Errorf("insert dm channel: %w", err)
	}

	// If the returned ID differs from what we tried to insert, the channel already existed.
	created := ch.ID == channelID
	if created {
		_, err = tx.Exec(ctx,
			`INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2), ($1, $3)
			 ON CONFLICT (channel_id, user_id) DO NOTHING`,
			channelID, userID1, userID2,
		)
		if err != nil {
			return nil, false, fmt.Errorf("insert dm participants: %w", err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, false, fmt.Errorf("commit tx: %w", err)
	}
	return &ch, created, nil
}

func (s *ChatStore) CreateGroupDMChannel(ctx context.Context, creatorID, name string, participantIDs []string) (*models.Channel, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	channelID := models.NewID()
	now := time.Now()
	if name == "" {
		name = "Group DM"
	}

	var ch models.Channel
	err = tx.QueryRow(ctx,
		`INSERT INTO channels (id, name, type, is_private, dm_status, dm_initiator_id, created_at)
		 VALUES ($1, $2, 4, true, 'active', $3, $4)
		 RETURNING id, COALESCE(server_id, ''), name, type, topic, position, is_private, dm_status, COALESCE(dm_initiator_id, ''), content_warning, COALESCE(voice_text_channel_id, ''), created_at`,
		channelID, name, creatorID, now,
	).Scan(&ch.ID, &ch.ServerID, &ch.Name, &ch.Type, &ch.Topic, &ch.Position, &ch.IsPrivate, &ch.DMStatus, &ch.DMInitiatorID, &ch.ContentWarning, &ch.VoiceTextChannelID, &ch.CreatedAt)
	if err != nil {
		return nil, fmt.Errorf("insert group dm channel: %w", err)
	}

	for _, uid := range participantIDs {
		_, err = tx.Exec(ctx,
			`INSERT INTO channel_members (channel_id, user_id) VALUES ($1, $2)`,
			channelID, uid,
		)
		if err != nil {
			return nil, fmt.Errorf("insert group dm participant %s: %w", uid, err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("commit tx: %w", err)
	}
	return &ch, nil
}

func (s *ChatStore) GetDMChannelByPairKey(ctx context.Context, userID1, userID2 string) (*models.Channel, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	pairKey := dmPairKey(userID1, userID2)
	var ch models.Channel
	err := s.pool.QueryRow(ctx,
		`SELECT id, COALESCE(server_id, ''), name, type, topic, position, is_private, dm_status, COALESCE(dm_initiator_id, ''), content_warning, COALESCE(voice_text_channel_id, ''), created_at
		 FROM channels WHERE dm_pair_key = $1`, pairKey,
	).Scan(&ch.ID, &ch.ServerID, &ch.Name, &ch.Type, &ch.Topic, &ch.Position, &ch.IsPrivate, &ch.DMStatus, &ch.DMInitiatorID, &ch.ContentWarning, &ch.VoiceTextChannelID, &ch.CreatedAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("lookup dm channel by pair key: %w", err)
	}
	return &ch, nil
}

func (s *ChatStore) UpdateDMStatus(ctx context.Context, channelID, status string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx,
		`UPDATE channels SET dm_status = $2 WHERE id = $1`,
		channelID, status,
	)
	if err != nil {
		return fmt.Errorf("update dm status: %w", err)
	}
	return nil
}

func (s *ChatStore) ShareAnyServer(ctx context.Context, userID1, userID2 string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var exists bool
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS(
			SELECT 1 FROM members m1
			JOIN members m2 ON m1.server_id = m2.server_id
			WHERE m1.user_id = $1 AND m2.user_id = $2
		)`,
		userID1, userID2,
	).Scan(&exists)
	if err != nil {
		return false, fmt.Errorf("check shared server: %w", err)
	}
	return exists, nil
}

func (s *ChatStore) GetMutualServers(ctx context.Context, userID1, userID2 string) ([]*models.Server, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT s.id, s.name, COALESCE(s.icon_url,''), s.owner_id, s.created_at
		 FROM servers s
		 JOIN members m1 ON m1.server_id = s.id AND m1.user_id = $1
		 JOIN members m2 ON m2.server_id = s.id AND m2.user_id = $2
		 ORDER BY s.name
		 LIMIT 50`,
		userID1, userID2,
	)
	if err != nil {
		return nil, fmt.Errorf("query mutual servers: %w", err)
	}
	defer rows.Close()

	var servers []*models.Server
	for rows.Next() {
		var srv models.Server
		if err := rows.Scan(&srv.ID, &srv.Name, &srv.IconURL, &srv.OwnerID, &srv.CreatedAt); err != nil {
			return nil, fmt.Errorf("scan server: %w", err)
		}
		servers = append(servers, &srv)
	}
	return servers, rows.Err()
}

// GetDMOtherParticipantID returns the other participant's user ID in a DM channel.
// The caller must already be a confirmed member of the channel (e.g. via GetChannelAndCheckMembership).
// If no other member exists, it returns userID itself, indicating a self-DM.
// deleted says the other participant's account was deleted.
func (s *ChatStore) GetDMOtherParticipantID(ctx context.Context, channelID, userID string) (otherID string, deleted bool, err error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	err = s.pool.QueryRow(ctx,
		`SELECT cm.user_id, u.deleted_at IS NOT NULL
		   FROM channel_members cm JOIN users u ON u.id = cm.user_id
		  WHERE cm.channel_id = $1 AND cm.user_id != $2 LIMIT 1`,
		channelID, userID,
	).Scan(&otherID, &deleted)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			// Self-DM: only member is the caller themselves.
			return userID, false, nil
		}
		return "", false, fmt.Errorf("get DM other participant: %w", err)
	}
	return otherID, deleted, nil
}

func (s *ChatStore) ListDMChannelsWithParticipants(ctx context.Context, userID string) ([]*models.DMChannelWithParticipants, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT c.id, COALESCE(c.server_id, ''), c.name, c.type, c.topic, c.position, c.is_private, c.dm_status, COALESCE(c.dm_initiator_id, ''), c.content_warning, c.created_at,
		        u.id, u.username, COALESCE(u.display_name, ''), COALESCE(u.avatar_url, ''), u.emoji_scale, u.created_at
		 FROM channels c
		 JOIN channel_members my_cm ON my_cm.channel_id = c.id AND my_cm.user_id = $1
		 JOIN channel_members all_cm ON all_cm.channel_id = c.id
		 JOIN users u ON u.id = all_cm.user_id
		 WHERE c.type IN (3, 4) AND c.dm_status = 'active'
		 ORDER BY c.created_at DESC, c.id, u.id`, userID,
	)
	if err != nil {
		return nil, fmt.Errorf("query dm channels with participants: %w", err)
	}
	defer rows.Close()

	return scanDMChannelsWithParticipants(rows)
}

func (s *ChatStore) ListPendingDMRequests(ctx context.Context, recipientID string) ([]*models.DMChannelWithParticipants, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT c.id, COALESCE(c.server_id, ''), c.name, c.type, c.topic, c.position, c.is_private, c.dm_status, COALESCE(c.dm_initiator_id, ''), c.content_warning, c.created_at,
		        u.id, u.username, COALESCE(u.display_name, ''), COALESCE(u.avatar_url, ''), u.emoji_scale, u.created_at
		 FROM channels c
		 JOIN channel_members my_cm ON my_cm.channel_id = c.id AND my_cm.user_id = $1
		 JOIN channel_members all_cm ON all_cm.channel_id = c.id
		 JOIN users u ON u.id = all_cm.user_id
		 WHERE c.type = 3 AND c.dm_status = 'pending' AND c.dm_initiator_id != $1
		 ORDER BY c.created_at DESC, c.id, u.id`, recipientID,
	)
	if err != nil {
		return nil, fmt.Errorf("query pending dm requests: %w", err)
	}
	defer rows.Close()

	return scanDMChannelsWithParticipants(rows)
}

// scanDMChannelsWithParticipants groups rows by channel, building DMChannelWithParticipants.
func scanDMChannelsWithParticipants(rows pgx.Rows) ([]*models.DMChannelWithParticipants, error) {
	var result []*models.DMChannelWithParticipants
	var current *models.DMChannelWithParticipants

	for rows.Next() {
		var ch models.Channel
		var u models.User
		if err := rows.Scan(
			&ch.ID, &ch.ServerID, &ch.Name, &ch.Type, &ch.Topic, &ch.Position, &ch.IsPrivate, &ch.DMStatus, &ch.DMInitiatorID, &ch.ContentWarning, &ch.CreatedAt,
			&u.ID, &u.Username, &u.DisplayName, &u.AvatarURL, &u.EmojiScale, &u.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("scan dm channel with participant: %w", err)
		}

		if current == nil || current.Channel.ID != ch.ID {
			current = &models.DMChannelWithParticipants{Channel: ch}
			result = append(result, current)
		}
		current.Participants = append(current.Participants, u)
	}
	return result, rows.Err()
}

func (s *ChatStore) UpdateServer(ctx context.Context, serverID string, name, iconURL, welcomeMessage, rules *string, onboardingEnabled, rulesRequired, defaultChannelPrivacy *bool, bannerURL *string) (*models.Server, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	setClauses := []string{}
	args := []any{}
	argIdx := 1

	if name != nil {
		setClauses = append(setClauses, fmt.Sprintf("name = $%d", argIdx))
		args = append(args, *name)
		argIdx++
	}
	if iconURL != nil {
		setClauses = append(setClauses, fmt.Sprintf("icon_url = $%d", argIdx))
		args = append(args, *iconURL)
		argIdx++
	}
	if welcomeMessage != nil {
		setClauses = append(setClauses, fmt.Sprintf("welcome_message = $%d", argIdx))
		args = append(args, *welcomeMessage)
		argIdx++
	}
	if rules != nil {
		setClauses = append(setClauses, fmt.Sprintf("rules = $%d", argIdx))
		args = append(args, *rules)
		argIdx++
	}
	if onboardingEnabled != nil {
		setClauses = append(setClauses, fmt.Sprintf("onboarding_enabled = $%d", argIdx))
		args = append(args, *onboardingEnabled)
		argIdx++
	}
	if rulesRequired != nil {
		setClauses = append(setClauses, fmt.Sprintf("rules_required = $%d", argIdx))
		args = append(args, *rulesRequired)
		argIdx++
	}
	if defaultChannelPrivacy != nil {
		setClauses = append(setClauses, fmt.Sprintf("default_channel_privacy = $%d", argIdx))
		args = append(args, *defaultChannelPrivacy)
		argIdx++
	}
	if bannerURL != nil {
		setClauses = append(setClauses, fmt.Sprintf("banner_url = $%d", argIdx))
		args = append(args, *bannerURL)
		argIdx++
	}

	if len(setClauses) == 0 {
		return s.GetServer(ctx, serverID)
	}

	query := fmt.Sprintf(
		"UPDATE servers SET %s WHERE id = $%d RETURNING "+serverColumns,
		strings.Join(setClauses, ", "),
		argIdx,
	)
	args = append(args, serverID)

	srv, err := scanServer(s.pool.QueryRow(ctx, query, args...))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("server not found")
		}
		return nil, fmt.Errorf("update server: %w", err)
	}
	return srv, nil
}

// releasable picks the files that can be freed: those no server's icon or
// banner, user's avatar or banner, webhook avatar, emoji or sound uses, and
// no report holds as evidence. $1 is a server being deleted, whose own uses
// don't count, or NULL. Needs the attachments row aliased a. Lock the files
// FOR NO KEY UPDATE first, in an earlier statement, so emoji and sound
// creates (which take the file FOR SHARE) are seen, and so are user avatar
// and banner changes (UpdateUser takes the new file FOR SHARE too). Setting a
// server icon or banner or a webhook avatar takes no lock, so such a link set
// at the same moment as a release can still be left dangling.
var releasable = `NOT EXISTS (SELECT 1 FROM servers s WHERE ` + linksFile("s.icon_url") + ` AND s.id IS DISTINCT FROM $1::text)
	AND NOT EXISTS (SELECT 1 FROM servers s WHERE ` + linksFile("s.banner_url") + ` AND s.id IS DISTINCT FROM $1::text)
	AND NOT EXISTS (SELECT 1 FROM users u WHERE ` + linksFile("u.avatar_url") + `)
	AND NOT EXISTS (SELECT 1 FROM users u WHERE ` + linksFile("u.banner_url") + `)
	AND NOT EXISTS (SELECT 1 FROM webhooks w WHERE ` + linksFile("w.avatar_url") + ` AND w.server_id IS DISTINCT FROM $1::text)
	AND NOT EXISTS (SELECT 1 FROM server_emojis e WHERE e.attachment_id = a.id AND ($1::text IS NULL OR e.server_id IS DISTINCT FROM $1))
	AND NOT EXISTS (SELECT 1 FROM soundboard_sounds x WHERE x.attachment_id = a.id AND ($1::text IS NULL OR x.server_id IS DISTINCT FROM $1))
	AND ` + notReportEvidence

// linksFile is whether the URL column links attachment a, as /media/<id> or
// its thumbnail, /media/<id>/thumb. It matches the column's partial index on
// the URL's ID part (migration media_url_indexes) word for word.
func linksFile(column string) string {
	return `split_part(` + column + `, '/', 3) = a.id AND ` + column + ` LIKE '/media/%'`
}

func (s *ChatStore) DeleteServer(ctx context.Context, serverID, ownerID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// Lock the server first: a transfer racing this one either commits
		// before (and this refuses) or waits and finds the server gone.
		err := tx.QueryRow(ctx, `SELECT 1 FROM servers WHERE id = $1 AND owner_id = $2 FOR UPDATE`, serverID, ownerID).Scan(new(int))
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrOwnershipChanged
		}
		if err != nil {
			return fmt.Errorf("lock server: %w", err)
		}

		// As DeleteChannel does for one channel. Chat attachments are
		// claimed by the channels' release trigger when the cascade
		// deletes them.
		if err := releaseSpaces(ctx, tx, `channel_id IN (SELECT id FROM channels WHERE server_id = $1)`, serverID); err != nil {
			return err
		}

		// Lock the server's own files, so releasable sees any emoji or sound
		// made from them elsewhere meanwhile (see releasable).
		if _, err := tx.Exec(ctx,
			`SELECT a.id FROM attachments a
			  WHERE a.id IN (SELECT attachment_id FROM server_emojis WHERE server_id = $1
			                 UNION SELECT attachment_id FROM soundboard_sounds WHERE server_id = $1
			                 UNION SELECT split_part(u, '/', 3) FROM servers s, unnest(ARRAY[s.icon_url, s.banner_url]) u
			                        WHERE s.id = $1 AND u LIKE '/media/%')
			  ORDER BY a.id FOR NO KEY UPDATE`,
			serverID); err != nil {
			return fmt.Errorf("lock server files: %w", err)
		}

		// The server's own files, which nothing else releases. Only those
		// nothing outside the server still uses: a URL can be set to any
		// file, and a file isn't owned by the server it is set on.
		if _, err := tx.Exec(ctx,
			`UPDATE attachments a SET status = 'deleting', updated_at = now()
			  WHERE a.status = 'completed'
			    AND a.id IN (SELECT attachment_id FROM server_emojis WHERE server_id = $1
			                 UNION SELECT attachment_id FROM soundboard_sounds WHERE server_id = $1)
			    AND `+releasable,
			serverID); err != nil {
			return fmt.Errorf("release emoji and sounds: %w", err)
		}
		if _, err := tx.Exec(ctx,
			`UPDATE attachments a SET status = 'deleting', updated_at = now()
			  WHERE a.id IN (SELECT split_part(u, '/', 3) FROM servers s, unnest(ARRAY[s.icon_url, s.banner_url]) u
			                  WHERE s.id = $1 AND u LIKE '/media/%')
			    AND a.status = 'completed'
			    AND a.upload_purpose IN ('server_icon', 'server_banner')
			    AND `+releasable,
			serverID); err != nil {
			return fmt.Errorf("release icon and banner: %w", err)
		}

		// Members' notification settings for the server, its categories and
		// its channels are keyed by ID, without a foreign key to cascade.
		if _, err := tx.Exec(ctx,
			`DELETE FROM notification_preferences
			  WHERE (scope_type = 'server' AND scope_id = $1)
			     OR (scope_type = 'category' AND scope_id IN (SELECT id FROM channel_groups WHERE server_id = $1))
			     OR (scope_type = 'channel' AND scope_id IN (SELECT id FROM channels WHERE server_id = $1))`,
			serverID); err != nil {
			return fmt.Errorf("delete notification preferences: %w", err)
		}

		if _, err := tx.Exec(ctx, `DELETE FROM servers WHERE id = $1`, serverID); err != nil {
			return fmt.Errorf("delete server: %w", err)
		}
		return nil
	})
}

func (s *ChatStore) TransferServerOwnership(ctx context.Context, serverID, fromOwnerID, newOwnerID string) (*models.Server, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var srv *models.Server
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		// In the lock order given at refuseOwner.
		for _, q := range []struct {
			sql  string
			args []any
		}{
			{`SELECT 1 FROM users WHERE id = $1 AND NOT is_federated FOR SHARE`, []any{newOwnerID}},
			{`SELECT 1 FROM members WHERE server_id = $1 AND user_id = $2 FOR KEY SHARE`, []any{serverID, newOwnerID}},
		} {
			err := tx.QueryRow(ctx, q.sql, q.args...).Scan(new(int))
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrOwnershipChanged
			}
			if err != nil {
				return fmt.Errorf("lock new owner: %w", err)
			}
		}
		var err error
		srv, err = scanServer(tx.QueryRow(ctx,
			`UPDATE servers SET owner_id = $3, updated_at = now()
			  WHERE id = $1 AND owner_id = $2
			 RETURNING `+serverColumns,
			serverID, fromOwnerID, newOwnerID))
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrOwnershipChanged
		}
		if err != nil {
			return fmt.Errorf("transfer server ownership: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return srv, nil
}

// refuseOwner returns ErrMemberIsOwner if userID owns the server, after a
// transaction deleted their membership, so it rolls back. A transfer locks
// the new owner's membership FOR KEY SHARE before taking the server
// (TransferServerOwnership): a removal either deleted it first, and the
// transfer finds no member, or its delete waited out the transfer, and this
// statement, reading after it, sees the new owner. Nothing locks the server
// row, which every leave, kick and ban would otherwise queue on.
//
// Lock order around a server's owner: the new owner's users row (FOR SHARE,
// which DeleteAccount's session lock conflicts with, and which the owner_id
// trigger takes too late to set the order), then their members row, then
// the servers row.
func refuseOwner(ctx context.Context, tx pgx.Tx, userID, serverID string) error {
	var owns bool
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM servers WHERE id = $1 AND owner_id = $2)`,
		serverID, userID).Scan(&owns); err != nil {
		return fmt.Errorf("check owner: %w", err)
	}
	if owns {
		return ErrMemberIsOwner
	}
	return nil
}

func (s *ChatStore) AcknowledgeRules(ctx context.Context, userID, serverID string) (time.Time, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	now := time.Now()
	result, err := s.pool.Exec(ctx,
		`UPDATE members SET rules_acknowledged_at = $1 WHERE user_id = $2 AND server_id = $3`,
		now, userID, serverID,
	)
	if err != nil {
		return time.Time{}, fmt.Errorf("acknowledge rules: %w", err)
	}
	if result.RowsAffected() == 0 {
		return time.Time{}, fmt.Errorf("member not found")
	}
	return now, nil
}

func (s *ChatStore) CompleteOnboarding(ctx context.Context, userID, serverID string, channelIDs, roleIDs []string) (time.Time, []string, []string, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return time.Time{}, nil, nil, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	now := time.Now()

	// Set onboarding completed timestamp.
	_, err = tx.Exec(ctx,
		`UPDATE members SET onboarding_completed_at = $1 WHERE user_id = $2 AND server_id = $3`,
		now, userID, serverID,
	)
	if err != nil {
		return time.Time{}, nil, nil, fmt.Errorf("set onboarding completed: %w", err)
	}

	// Validate and join channels (skip invalid/private).
	var skippedChannelIDs []string
	if len(channelIDs) > 0 {
		rows, err := tx.Query(ctx,
			`SELECT id FROM channels WHERE id = ANY($1) AND server_id = $2 AND is_private = false`,
			channelIDs, serverID,
		)
		if err != nil {
			return time.Time{}, nil, nil, fmt.Errorf("validate channels: %w", err)
		}
		validChannels := make(map[string]bool)
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return time.Time{}, nil, nil, fmt.Errorf("scan channel id: %w", err)
			}
			validChannels[id] = true
		}
		rows.Close()

		for _, id := range channelIDs {
			if !validChannels[id] {
				skippedChannelIDs = append(skippedChannelIDs, id)
			}
		}

		// Join valid channels.
		var validIDs []string
		for id := range validChannels {
			validIDs = append(validIDs, id)
		}
		if len(validIDs) > 0 {
			_, err = tx.Exec(ctx,
				`INSERT INTO channel_members (channel_id, user_id)
				 SELECT c.id, $2 FROM channels c WHERE c.id = ANY($1) AND `+notTextChat+`
				 ON CONFLICT (channel_id, user_id) DO NOTHING`,
				validIDs, userID,
			)
			if err != nil {
				return time.Time{}, nil, nil, fmt.Errorf("join channels: %w", err)
			}
		}
	}

	// Validate and assign roles (skip invalid/non-self-assignable). @everyone is
	// never stored in member_roles, even if it were somehow self-assignable.
	var skippedRoleIDs []string
	if len(roleIDs) > 0 {
		rows, err := tx.Query(ctx,
			`SELECT id FROM roles WHERE id = ANY($1) AND server_id = $2 AND id <> server_id AND is_self_assignable = true`,
			roleIDs, serverID,
		)
		if err != nil {
			return time.Time{}, nil, nil, fmt.Errorf("validate roles: %w", err)
		}
		validRoles := make(map[string]bool)
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return time.Time{}, nil, nil, fmt.Errorf("scan role id: %w", err)
			}
			validRoles[id] = true
		}
		rows.Close()

		for _, id := range roleIDs {
			if !validRoles[id] {
				skippedRoleIDs = append(skippedRoleIDs, id)
			}
		}

		// Assign valid roles.
		var validIDs []string
		for id := range validRoles {
			validIDs = append(validIDs, id)
		}
		if len(validIDs) > 0 {
			_, err = tx.Exec(ctx,
				`INSERT INTO member_roles (user_id, server_id, role_id)
				 SELECT $1, $2, unnest($3::text[])
				 ON CONFLICT (user_id, server_id, role_id) DO NOTHING`,
				userID, serverID, validIDs,
			)
			if err != nil {
				return time.Time{}, nil, nil, fmt.Errorf("assign roles: %w", err)
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return time.Time{}, nil, nil, fmt.Errorf("commit tx: %w", err)
	}

	return now, skippedChannelIDs, skippedRoleIDs, nil
}

func (s *ChatStore) CheckRulesAcknowledged(ctx context.Context, userID, serverID string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var acknowledged bool
	err := s.pool.QueryRow(ctx,
		`SELECT rules_acknowledged_at IS NOT NULL FROM members WHERE user_id = $1 AND server_id = $2`,
		userID, serverID,
	).Scan(&acknowledged)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return false, fmt.Errorf("member not found")
		}
		return false, fmt.Errorf("check rules acknowledged: %w", err)
	}
	return acknowledged, nil
}

func (s *ChatStore) GetDefaultChannels(ctx context.Context, serverID string) ([]*models.Channel, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT id, COALESCE(server_id, ''), name, type, topic, position, is_private, slow_mode_seconds, is_default, COALESCE(channel_group_id, ''), dm_status, COALESCE(dm_initiator_id, ''), content_warning, COALESCE(voice_text_channel_id, ''), permissions_synced, created_at
		 FROM channels WHERE server_id = $1 AND is_default = true AND is_private = false
		 ORDER BY position`, serverID,
	)
	if err != nil {
		return nil, fmt.Errorf("query default channels: %w", err)
	}
	defer rows.Close()

	var channels []*models.Channel
	for rows.Next() {
		var ch models.Channel
		if err := rows.Scan(&ch.ID, &ch.ServerID, &ch.Name, &ch.Type, &ch.Topic, &ch.Position, &ch.IsPrivate, &ch.SlowModeSeconds, &ch.IsDefault, &ch.ChannelGroupID, &ch.DMStatus, &ch.DMInitiatorID, &ch.ContentWarning, &ch.VoiceTextChannelID, &ch.PermissionsSynced, &ch.CreatedAt); err != nil {
			return nil, fmt.Errorf("scan default channel: %w", err)
		}
		channels = append(channels, &ch)
	}
	return channels, rows.Err()
}

func (s *ChatStore) GetSelfAssignableRoles(ctx context.Context, serverID string) ([]*models.Role, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT id, server_id, name, permissions, color, position, is_self_assignable, created_at
		 FROM roles WHERE server_id = $1 AND is_self_assignable = true
		 ORDER BY position DESC`, serverID,
	)
	if err != nil {
		return nil, fmt.Errorf("query self-assignable roles: %w", err)
	}
	defer rows.Close()

	var roles []*models.Role
	for rows.Next() {
		var r models.Role
		if err := rows.Scan(&r.ID, &r.ServerID, &r.Name, &r.Permissions, &r.Color, &r.Position, &r.IsSelfAssignable, &r.CreatedAt); err != nil {
			return nil, fmt.Errorf("scan self-assignable role: %w", err)
		}
		roles = append(roles, &r)
	}
	return roles, rows.Err()
}

// CreateServerFromTemplateParams holds all parameters for creating a server from a template.
type CreateServerFromTemplateParams struct {
	Name                  string
	IconURL               *string
	OwnerID               string
	WelcomeMessage        *string
	Rules                 *string
	OnboardingEnabled     bool
	RulesRequired         bool
	DefaultChannelPrivacy bool
	Channels              []TemplateChannelSpec
	Roles                 []TemplateRoleSpec
	// EveryonePermissions overrides the default @everyone permission set when
	// non-nil. A nil pointer means "use permissions.DefaultEveryonePermissions".
	EveryonePermissions *int64
	// ChannelGroups are created in declared order before channels. Each
	// ChannelSpec.GroupName is resolved to a group ID at creation time.
	ChannelGroups []TemplateChannelGroupSpec
}

// TemplateChannelSpec describes a channel to create with the server.
type TemplateChannelSpec struct {
	Name      string
	Type      int
	IsDefault bool
	IsPrivate bool
	RoleNames []string // roles (by name) that get access to this private channel
	// GroupName matches a TemplateChannelGroupSpec.Name declared on the same
	// request. An empty string or unmatched name means the channel is ungrouped.
	GroupName string
}

// TemplateChannelGroupSpec describes a channel category to create with the server.
// When AllowedRoleNames is non-empty, the category is gated: @everyone is denied
// ViewChannel and each named role is granted ViewChannel+SendMessages at the
// category level. Channels with permissions_synced=true inside this category
// inherit the gate automatically.
type TemplateChannelGroupSpec struct {
	Name             string
	AllowedRoleNames []string
}

// TemplateRoleSpec describes a role to create with the server.
type TemplateRoleSpec struct {
	Name             string
	Permissions      int64
	Color            int
	IsSelfAssignable bool
}

func (s *ChatStore) CreateServerFromTemplate(ctx context.Context, params CreateServerFromTemplateParams) (*models.Server, []*models.Channel, []*models.Role, []*models.ChannelGroup, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, nil, nil, nil, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	now := time.Now()
	serverID := models.NewID()

	// Insert server.
	_, err = tx.Exec(ctx,
		`INSERT INTO servers (id, name, icon_url, owner_id, created_at, welcome_message, rules, onboarding_enabled, rules_required, default_channel_privacy)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
		serverID, params.Name, params.IconURL, params.OwnerID, now,
		params.WelcomeMessage, params.Rules, params.OnboardingEnabled, params.RulesRequired, params.DefaultChannelPrivacy,
	)
	if err != nil {
		return nil, nil, nil, nil, fmt.Errorf("insert server: %w", err)
	}

	// Insert creator as member.
	_, err = tx.Exec(ctx,
		`INSERT INTO members (user_id, server_id, joined_at) VALUES ($1, $2, $3)`,
		params.OwnerID, serverID, now,
	)
	if err != nil {
		return nil, nil, nil, nil, fmt.Errorf("insert member: %w", err)
	}

	// Create @everyone role (id = serverID, position 0). Use the template's
	// override permission set if provided; otherwise fall back to the default.
	everyonePerms := permissions.DefaultEveryonePermissions
	if params.EveryonePermissions != nil {
		everyonePerms = *params.EveryonePermissions
	}
	_, err = tx.Exec(ctx,
		`INSERT INTO roles (id, server_id, name, permissions, color, position, created_at)
		 VALUES ($1, $1, '@everyone', $2, 0, 0, $3)`,
		serverID, everyonePerms, now,
	)
	if err != nil {
		return nil, nil, nil, nil, fmt.Errorf("insert everyone role: %w", err)
	}

	// Insert channel groups in declared order, building a name → ID lookup
	// so channels can resolve their group assignment below.
	groupIDByName := make(map[string]string, len(params.ChannelGroups))
	createdGroups := make([]*models.ChannelGroup, 0, len(params.ChannelGroups))
	for i, g := range params.ChannelGroups {
		groupID := models.NewID()
		cg := &models.ChannelGroup{
			ID:        groupID,
			ServerID:  serverID,
			Name:      g.Name,
			Position:  i,
			CreatedAt: now,
		}
		_, err = tx.Exec(ctx,
			`INSERT INTO channel_groups (id, server_id, name, position, created_at)
			 VALUES ($1, $2, $3, $4, $5)`,
			cg.ID, cg.ServerID, cg.Name, cg.Position, cg.CreatedAt,
		)
		if err != nil {
			return nil, nil, nil, nil, fmt.Errorf("insert channel group %q: %w", g.Name, err)
		}
		groupIDByName[g.Name] = cg.ID
		createdGroups = append(createdGroups, cg)
	}

	// Insert channels.
	var channels []*models.Channel
	for i, spec := range params.Channels {
		chID := models.NewID()

		// Resolve group name → ID. An unmatched or empty name means the channel
		// is ungrouped (NULL channel_group_id). Empty string = ungrouped,
		// matching the existing convention elsewhere in this store.
		groupIDStr := groupIDByName[spec.GroupName]
		var groupIDSQL any // nil → SQL NULL via pgx
		if groupIDStr != "" {
			groupIDSQL = groupIDStr
		}

		// permissions_synced invariant: true iff the channel has a group AND
		// has no per-channel overrides. Private channels always get at least a
		// deny-@everyone ViewChannel override (see loop further below), so they
		// must land with permissions_synced = false even when grouped.
		permSynced := groupIDStr != "" && !spec.IsPrivate

		if spec.Type == 2 { // CHANNEL_TYPE_VOICE — create with companion text channel.
			textID := models.NewID()
			// Create companion text channel FIRST so the FK reference from the voice channel is valid.
			_, err = tx.Exec(ctx,
				`INSERT INTO channels (id, server_id, name, type, position, is_private, is_default, channel_group_id, permissions_synced, created_at)
				 VALUES ($1, $2, $3, 1, $4, $5, false, $6, $7, $8)`,
				textID, serverID, spec.Name, i, spec.IsPrivate, groupIDSQL, permSynced, now,
			)
			if err != nil {
				return nil, nil, nil, nil, fmt.Errorf("insert companion text channel for %q: %w", spec.Name, err)
			}
			_, err = tx.Exec(ctx,
				`INSERT INTO channels (id, server_id, name, type, position, is_private, is_default, channel_group_id, voice_text_channel_id, permissions_synced, created_at)
				 VALUES ($1, $2, $3, 2, $4, $5, $6, $7, $8, $9, $10)`,
				chID, serverID, spec.Name, i, spec.IsPrivate, spec.IsDefault, groupIDSQL, textID, permSynced, now,
			)
			if err != nil {
				return nil, nil, nil, nil, fmt.Errorf("insert voice channel %q: %w", spec.Name, err)
			}
			voiceCh := &models.Channel{
				ID:                 chID,
				ServerID:           serverID,
				Name:               spec.Name,
				Type:               2,
				Position:           i,
				IsPrivate:          spec.IsPrivate,
				IsDefault:          spec.IsDefault,
				ChannelGroupID:     groupIDStr,
				VoiceTextChannelID: textID,
				PermissionsSynced:  permSynced,
				CreatedAt:          now,
			}
			channels = append(channels, voiceCh)
			// Include companion in returned channels for key distribution.
			textCh := &models.Channel{
				ID:                textID,
				ServerID:          serverID,
				Name:              spec.Name,
				Type:              1,
				Position:          i,
				IsPrivate:         spec.IsPrivate,
				ChannelGroupID:    groupIDStr,
				PermissionsSynced: permSynced,
				CreatedAt:         now,
			}
			channels = append(channels, textCh)
		} else {
			_, err = tx.Exec(ctx,
				`INSERT INTO channels (id, server_id, name, type, position, is_private, is_default, channel_group_id, permissions_synced, created_at)
				 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
				chID, serverID, spec.Name, spec.Type, i, spec.IsPrivate, spec.IsDefault, groupIDSQL, permSynced, now,
			)
			if err != nil {
				return nil, nil, nil, nil, fmt.Errorf("insert channel %q: %w", spec.Name, err)
			}
			ch := &models.Channel{
				ID:                chID,
				ServerID:          serverID,
				Name:              spec.Name,
				Type:              spec.Type,
				Position:          i,
				IsPrivate:         spec.IsPrivate,
				IsDefault:         spec.IsDefault,
				ChannelGroupID:    groupIDStr,
				PermissionsSynced: permSynced,
				CreatedAt:         now,
			}
			channels = append(channels, ch)
		}
	}

	// Insert roles. Position starts at 1 so custom roles don't collide with
	// @everyone (position 0) under the roles_server_position_unique constraint.
	var roles []*models.Role
	for i, spec := range params.Roles {
		pos := i + 1
		roleID := models.NewID()
		_, err = tx.Exec(ctx,
			`INSERT INTO roles (id, server_id, name, permissions, color, position, is_self_assignable, created_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
			roleID, serverID, spec.Name, spec.Permissions, spec.Color, pos, spec.IsSelfAssignable, now,
		)
		if err != nil {
			return nil, nil, nil, nil, fmt.Errorf("insert role %q: %w", spec.Name, err)
		}
		roles = append(roles, &models.Role{
			ID:               roleID,
			ServerID:         serverID,
			Name:             spec.Name,
			Permissions:      spec.Permissions,
			Color:            spec.Color,
			Position:         pos,
			IsSelfAssignable: spec.IsSelfAssignable,
			CreatedAt:        now,
		})
	}

	// Build role name → ID lookup for permission overrides.
	roleIDByName := make(map[string]string, len(roles))
	for _, r := range roles {
		roleIDByName[r.Name] = r.ID
	}

	// Create permission overrides for private channels. Every private channel
	// gets a deny-@everyone ViewChannel override so it is invisible by default,
	// matching the behavior of UpdateChannelPrivacy for post-creation toggling.
	// If RoleNames are specified, those roles additionally get allow overrides
	// for ViewChannel + SendMessages. The owner bypass in the permission
	// resolver ensures the creator can still see the channel even when no
	// roles are named.
	for _, ch := range channels {
		spec := params.Channels[ch.Position]
		if !spec.IsPrivate {
			continue
		}
		// @everyone role has id = serverID.
		denyOverrideID := models.NewID()
		_, err = tx.Exec(ctx,
			`INSERT INTO permission_overrides (id, channel_id, role_id, allow, deny)
			 VALUES ($1, $2, $3, 0, $4)`,
			denyOverrideID, ch.ID, serverID, permissions.ViewChannel,
		)
		if err != nil {
			return nil, nil, nil, nil, fmt.Errorf("insert @everyone deny override for channel %q: %w", ch.Name, err)
		}
		if len(spec.RoleNames) == 0 {
			continue
		}
		allow := permissions.ViewChannel | permissions.SendMessages
		for _, roleName := range spec.RoleNames {
			roleID, ok := roleIDByName[roleName]
			if !ok {
				// Handler-level validation should catch this; be defensive.
				continue
			}
			overrideID := models.NewID()
			_, err = tx.Exec(ctx,
				`INSERT INTO permission_overrides (id, channel_id, role_id, allow, deny)
				 VALUES ($1, $2, $3, $4, 0)`,
				overrideID, ch.ID, roleID, allow,
			)
			if err != nil {
				return nil, nil, nil, nil, fmt.Errorf("insert permission override for channel %q role %q: %w", ch.Name, roleName, err)
			}
		}
	}

	// Create permission overrides for gated channel groups: deny @everyone
	// ViewChannel at the category level and allow each named role
	// ViewChannel + SendMessages. Any synced channel inside the group
	// inherits the gate automatically.
	for i, cg := range createdGroups {
		spec := params.ChannelGroups[i]
		if len(spec.AllowedRoleNames) == 0 {
			continue
		}
		// @everyone role has id = serverID.
		denyOverrideID := models.NewID()
		_, err = tx.Exec(ctx,
			`INSERT INTO permission_overrides (id, channel_group_id, role_id, allow, deny)
			 VALUES ($1, $2, $3, 0, $4)`,
			denyOverrideID, cg.ID, serverID, permissions.ViewChannel,
		)
		if err != nil {
			return nil, nil, nil, nil, fmt.Errorf("insert @everyone deny override for channel group %q: %w", cg.Name, err)
		}
		allow := permissions.ViewChannel | permissions.SendMessages
		for _, roleName := range spec.AllowedRoleNames {
			roleID, ok := roleIDByName[roleName]
			if !ok {
				// Handler-level validation should catch this; be defensive.
				continue
			}
			overrideID := models.NewID()
			_, err = tx.Exec(ctx,
				`INSERT INTO permission_overrides (id, channel_group_id, role_id, allow, deny)
				 VALUES ($1, $2, $3, $4, 0)`,
				overrideID, cg.ID, roleID, allow,
			)
			if err != nil {
				return nil, nil, nil, nil, fmt.Errorf("insert permission override for channel group %q role %q: %w", cg.Name, roleName, err)
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, nil, nil, nil, fmt.Errorf("commit tx: %w", err)
	}

	srv := &models.Server{
		ID:                    serverID,
		Name:                  params.Name,
		IconURL:               params.IconURL,
		OwnerID:               params.OwnerID,
		CreatedAt:             now,
		WelcomeMessage:        params.WelcomeMessage,
		Rules:                 params.Rules,
		OnboardingEnabled:     params.OnboardingEnabled,
		RulesRequired:         params.RulesRequired,
		DefaultChannelPrivacy: params.DefaultChannelPrivacy,
	}

	return srv, channels, roles, createdGroups, nil
}

// scanSystemMessageConfig is a helper column list for consistent scanning.
var systemMessageConfigColumns = `server_id, welcome_channel_id, mod_log_channel_id,
	join_enabled, join_template, leave_enabled, leave_template,
	kick_enabled, kick_template, ban_enabled, ban_template,
	timeout_enabled, timeout_template, updated_at`

func scanSystemMessageConfig(row interface{ Scan(...any) error }) (*models.ServerSystemMessageConfig, error) {
	var cfg models.ServerSystemMessageConfig
	err := row.Scan(
		&cfg.ServerID, &cfg.WelcomeChannelID, &cfg.ModLogChannelID,
		&cfg.JoinEnabled, &cfg.JoinTemplate, &cfg.LeaveEnabled, &cfg.LeaveTemplate,
		&cfg.KickEnabled, &cfg.KickTemplate, &cfg.BanEnabled, &cfg.BanTemplate,
		&cfg.TimeoutEnabled, &cfg.TimeoutTemplate, &cfg.UpdatedAt,
	)
	return &cfg, err
}

func (s *ChatStore) GetSystemMessageConfig(ctx context.Context, serverID string) (*models.ServerSystemMessageConfig, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	query := fmt.Sprintf("SELECT %s FROM server_system_message_config WHERE server_id = $1", systemMessageConfigColumns)
	cfg, err := scanSystemMessageConfig(s.pool.QueryRow(ctx, query, serverID))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil // no config row — use defaults
		}
		return nil, fmt.Errorf("get system message config: %w", err)
	}
	return cfg, nil
}

func (s *ChatStore) UpsertSystemMessageConfig(ctx context.Context, serverID string, opts UpsertSystemMessageConfigOpts) (*models.ServerSystemMessageConfig, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	// The fields given go into the new row, or over those of the existing one.
	cols, values := []string{"server_id"}, []string{"$1"}
	setClauses := []string{"updated_at = now()"}
	args := []any{serverID}

	addOpt := func(col string, val any) {
		args = append(args, val)
		cols = append(cols, col)
		values = append(values, fmt.Sprintf("$%d", len(args)))
		setClauses = append(setClauses, fmt.Sprintf("%s = EXCLUDED.%s", col, col))
	}

	// An empty channel ID clears it.
	if opts.WelcomeChannelID != nil {
		addOpt("welcome_channel_id", nilIfEmpty(*opts.WelcomeChannelID))
	}
	if opts.ModLogChannelID != nil {
		addOpt("mod_log_channel_id", nilIfEmpty(*opts.ModLogChannelID))
	}
	if opts.JoinEnabled != nil {
		addOpt("join_enabled", *opts.JoinEnabled)
	}
	if opts.JoinTemplate != nil {
		addOpt("join_template", *opts.JoinTemplate)
	}
	if opts.LeaveEnabled != nil {
		addOpt("leave_enabled", *opts.LeaveEnabled)
	}
	if opts.LeaveTemplate != nil {
		addOpt("leave_template", *opts.LeaveTemplate)
	}
	if opts.KickEnabled != nil {
		addOpt("kick_enabled", *opts.KickEnabled)
	}
	if opts.KickTemplate != nil {
		addOpt("kick_template", *opts.KickTemplate)
	}
	if opts.BanEnabled != nil {
		addOpt("ban_enabled", *opts.BanEnabled)
	}
	if opts.BanTemplate != nil {
		addOpt("ban_template", *opts.BanTemplate)
	}
	if opts.TimeoutEnabled != nil {
		addOpt("timeout_enabled", *opts.TimeoutEnabled)
	}
	if opts.TimeoutTemplate != nil {
		addOpt("timeout_template", *opts.TimeoutTemplate)
	}

	query := fmt.Sprintf(
		`INSERT INTO server_system_message_config (%s) VALUES (%s)
		 ON CONFLICT (server_id) DO UPDATE SET %s
		 RETURNING %s`,
		strings.Join(cols, ", "), strings.Join(values, ", "), strings.Join(setClauses, ", "),
		systemMessageConfigColumns,
	)

	cfg, err := scanSystemMessageConfig(s.pool.QueryRow(ctx, query, args...))
	if err != nil {
		return nil, fmt.Errorf("upsert system message config: %w", err)
	}
	return cfg, nil
}
