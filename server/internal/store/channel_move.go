package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/mezalabs/meza/internal/models"
)

var (
	// ErrInvalidChannelMove is returned when a MoveChannel request names a
	// channel or anchor that cannot take part in the move.
	ErrInvalidChannelMove = errors.New("invalid channel move")
	// ErrMoveNeedsOverrideCopy is returned when a channel synced to its
	// category would leave it for no category, which copies the category's
	// overrides onto it, and the caller was not allowed to do that.
	ErrMoveNeedsOverrideCopy = errors.New("moving a synced channel out of its category copies its overrides")
)

// planChannelMove returns the server's channels in their new order after
// moving channelID into groupID directly before beforeID, or after the last
// visible channel of groupID when beforeID is empty. channels must be in
// their current order. Companion text channels of voice channels are hidden
// in the sidebar, so they can neither be moved nor be an anchor, and they
// keep their place in the order.
func planChannelMove(channels []*models.Channel, channelID, groupID, beforeID string) ([]*models.Channel, error) {
	companions := make(map[string]bool)
	for _, c := range channels {
		if c.VoiceTextChannelID != "" {
			companions[c.VoiceTextChannelID] = true
		}
	}
	if companions[channelID] {
		return nil, fmt.Errorf("%w: a voice channel's text channel moves with it", ErrInvalidChannelMove)
	}
	if beforeID == channelID {
		return nil, fmt.Errorf("%w: a channel cannot be placed before itself", ErrInvalidChannelMove)
	}

	var moved *models.Channel
	rest := make([]*models.Channel, 0, len(channels))
	for _, c := range channels {
		if c.ID == channelID {
			moved = c
			continue
		}
		rest = append(rest, c)
	}
	if moved == nil {
		return nil, fmt.Errorf("channel %w", ErrNotFound)
	}

	insertAt := len(rest)
	if beforeID != "" {
		insertAt = -1
		for i, c := range rest {
			if c.ID == beforeID {
				if companions[c.ID] || c.ChannelGroupID != groupID {
					return nil, fmt.Errorf("%w: before_channel_id is not in the destination category", ErrInvalidChannelMove)
				}
				insertAt = i
				break
			}
		}
		if insertAt < 0 {
			return nil, fmt.Errorf("%w: before_channel_id is not a channel of this server", ErrInvalidChannelMove)
		}
	} else {
		for i := len(rest) - 1; i >= 0; i-- {
			if rest[i].ChannelGroupID == groupID && !companions[rest[i].ID] {
				insertAt = i + 1
				break
			}
		}
	}

	ordered := make([]*models.Channel, 0, len(channels))
	ordered = append(ordered, rest[:insertAt]...)
	ordered = append(ordered, moved)
	ordered = append(ordered, rest[insertAt:]...)
	return ordered, nil
}

// MoveChannel moves a server channel into groupID ("" for no category),
// directly before beforeID ("" for last in that category), and renumbers the
// server's channel positions 0..n-1, all in one transaction. A voice
// channel's companion text channel follows it into the new category.
//
// When the category changes, the moved channel (and its companion) stop being
// synced to a category. One that was synced and leaves its category for none
// first gets a copy of that category's overrides, so its effective
// permissions don't change; that needs mayCopyOverrides, or the move fails
// with ErrMoveNeedsOverrideCopy.
//
// It returns every channel whose position, category or sync flag changed.
func (s *ChatStore) MoveChannel(ctx context.Context, serverID, channelID, groupID, beforeID string, mayCopyOverrides bool) ([]*models.Channel, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	if groupID != "" {
		var ok bool
		err := tx.QueryRow(ctx,
			`SELECT true FROM channel_groups WHERE id = $1 AND server_id = $2 FOR SHARE`,
			groupID, serverID,
		).Scan(&ok)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("channel group %w", ErrNotFound)
		}
		if err != nil {
			return nil, fmt.Errorf("lock channel group: %w", err)
		}
	}

	if err := lockChannels(ctx, tx, `server_id = $1`, serverID); err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx,
		`SELECT id, COALESCE(server_id, ''), name, type, topic, position, is_private, slow_mode_seconds, is_default, COALESCE(channel_group_id, ''), dm_status, COALESCE(dm_initiator_id, ''), content_warning, COALESCE(voice_text_channel_id, ''), permissions_synced, created_at
		 FROM channels
		 WHERE server_id = $1
		 ORDER BY position, created_at, id
		 FOR NO KEY UPDATE`, serverID,
	)
	if err != nil {
		return nil, fmt.Errorf("lock channels: %w", err)
	}
	var channels []*models.Channel
	for rows.Next() {
		var ch models.Channel
		if err := rows.Scan(&ch.ID, &ch.ServerID, &ch.Name, &ch.Type, &ch.Topic, &ch.Position, &ch.IsPrivate, &ch.SlowModeSeconds, &ch.IsDefault, &ch.ChannelGroupID, &ch.DMStatus, &ch.DMInitiatorID, &ch.ContentWarning, &ch.VoiceTextChannelID, &ch.PermissionsSynced, &ch.CreatedAt); err != nil {
			rows.Close()
			return nil, fmt.Errorf("scan channel: %w", err)
		}
		channels = append(channels, &ch)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read channels: %w", err)
	}

	ordered, err := planChannelMove(channels, channelID, groupID, beforeID)
	if err != nil {
		return nil, err
	}

	// The moved channel and, for a voice channel, its companion change
	// category together.
	var regrouped []*models.Channel
	for _, c := range channels {
		if c.ID == channelID {
			regrouped = append(regrouped, c)
			if c.VoiceTextChannelID != "" {
				for _, comp := range channels {
					if comp.ID == c.VoiceTextChannelID {
						regrouped = append(regrouped, comp)
					}
				}
			}
		}
	}

	changed := make(map[string]bool)
	for _, c := range regrouped {
		if c.ChannelGroupID == groupID {
			continue
		}
		if c.ChannelGroupID != "" && groupID == "" && c.PermissionsSynced {
			if !mayCopyOverrides {
				return nil, ErrMoveNeedsOverrideCopy
			}
			if _, err := tx.Exec(ctx,
				`INSERT INTO permission_overrides (id, channel_id, role_id, user_id, allow, deny)
				 SELECT gen_random_uuid(), $2, po.role_id, po.user_id, po.allow, po.deny
				 FROM permission_overrides po
				 WHERE po.channel_group_id = $1
				 ON CONFLICT DO NOTHING`,
				c.ChannelGroupID, c.ID,
			); err != nil {
				return nil, fmt.Errorf("copy category overrides to channel: %w", err)
			}
		}
		// Matches UpdateChannel: a channel that changes category is no longer
		// synced to one (leaving to none, its overrides were just copied).
		c.ChannelGroupID = groupID
		c.PermissionsSynced = false
		changed[c.ID] = true
	}

	for i, c := range ordered {
		if c.Position != i {
			c.Position = i
			changed[c.ID] = true
		}
	}

	var out []*models.Channel
	for _, c := range ordered {
		if !changed[c.ID] {
			continue
		}
		var group any
		if c.ChannelGroupID != "" {
			group = c.ChannelGroupID
		}
		if _, err := tx.Exec(ctx,
			`UPDATE channels SET position = $1, channel_group_id = $2, permissions_synced = $3, updated_at = now() WHERE id = $4`,
			c.Position, group, c.PermissionsSynced, c.ID,
		); err != nil {
			return nil, fmt.Errorf("update channel position: %w", err)
		}
		out = append(out, c)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("commit: %w", err)
	}
	return out, nil
}
