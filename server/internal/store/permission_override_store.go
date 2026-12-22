package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/models"
	"github.com/mezalabs/meza/internal/permissions"
)

// PermissionOverrideStore implements PermissionOverrideStorer using PostgreSQL.
type PermissionOverrideStore struct {
	pool *pgxpool.Pool
}

// NewPermissionOverrideStore creates a new PermissionOverrideStore backed by a pgxpool.Pool.
func NewPermissionOverrideStore(pool *pgxpool.Pool) *PermissionOverrideStore {
	return &PermissionOverrideStore{pool: pool}
}

func (s *PermissionOverrideStore) SetOverride(ctx context.Context, override *models.PermissionOverride) (*models.PermissionOverride, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var channelGroupID, channelID *string
	if override.ChannelGroupID != "" {
		channelGroupID = &override.ChannelGroupID
	}
	if override.ChannelID != "" {
		channelID = &override.ChannelID
	}

	// User overrides use user_id instead of role_id.
	isUserOverride := override.UserID != ""

	var roleID, userID *string
	if override.RoleID != "" {
		roleID = &override.RoleID
	}
	if override.UserID != "" {
		userID = &override.UserID
	}

	// Determine the correct conflict target based on override type and scope.
	// Partial unique indexes require column-based ON CONFLICT with matching WHERE clauses.
	var conflictClause string
	if isUserOverride {
		if channelGroupID != nil {
			conflictClause = "(channel_group_id, user_id) WHERE channel_group_id IS NOT NULL AND user_id IS NOT NULL"
		} else {
			conflictClause = "(channel_id, user_id) WHERE channel_id IS NOT NULL AND user_id IS NOT NULL"
		}
	} else {
		if channelGroupID != nil {
			conflictClause = "(channel_group_id, role_id) WHERE channel_group_id IS NOT NULL"
		} else {
			conflictClause = "(channel_id, role_id) WHERE channel_id IS NOT NULL"
		}
	}

	// A user override allows something only while its user is a member,
	// checked in the write itself: the KEY SHARE lock on the members row makes
	// a concurrent RemoveMember wait for this write and then clear what it
	// allows (removeChannelAccess), or this write wait for the removal and
	// find no member. For a non-member it keeps only what it denies, as
	// leaving does, and writes nothing if that is nothing. The members row is
	// locked before the override and its text chat's, the order RemoveMember
	// takes them in.
	query := fmt.Sprintf(
		`WITH target AS (
		   SELECT NOT $8 OR EXISTS (
		          SELECT 1 FROM members m
		           WHERE m.user_id = $5
		             AND m.server_id = COALESCE((SELECT server_id FROM channels WHERE id = $3),
		                                        (SELECT server_id FROM channel_groups WHERE id = $2))
		             FOR KEY SHARE) AS member)
		 INSERT INTO permission_overrides (id, channel_group_id, channel_id, role_id, user_id, allow, deny)
		 SELECT $1, $2::text, $3::text, $4, $5, CASE WHEN member THEN $6::bigint ELSE 0 END, $7::bigint
		   FROM target WHERE member OR $7 <> 0
		 ON CONFLICT %s
		   DO UPDATE SET allow = EXCLUDED.allow, deny = EXCLUDED.deny
		 RETURNING id, COALESCE(channel_group_id, ''), COALESCE(channel_id, ''), COALESCE(role_id, ''), COALESCE(user_id, ''), allow, deny`,
		conflictClause,
	)

	err := s.pool.QueryRow(ctx, query,
		override.ID, channelGroupID, channelID, roleID, userID, override.Allow, override.Deny,
		isUserOverride && override.Allow != 0,
	).Scan(&override.ID, &override.ChannelGroupID, &override.ChannelID, &override.RoleID, &override.UserID, &override.Allow, &override.Deny)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("user %s is not a member: %w", override.UserID, ErrNotFound)
	}
	if err != nil {
		return nil, fmt.Errorf("upsert permission override: %w", err)
	}
	return override, nil
}

func (s *PermissionOverrideStore) DeleteOverride(ctx context.Context, targetID, roleID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	result, err := s.pool.Exec(ctx,
		`DELETE FROM permission_overrides
		 WHERE (channel_group_id = $1 OR channel_id = $1) AND role_id = $2`,
		targetID, roleID,
	)
	if err != nil {
		return fmt.Errorf("delete permission override: %w", err)
	}
	if result.RowsAffected() == 0 {
		return fmt.Errorf("permission override not found")
	}
	return nil
}

func (s *PermissionOverrideStore) DeleteOverrideByUser(ctx context.Context, targetID, userID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	result, err := s.pool.Exec(ctx,
		`DELETE FROM permission_overrides
		 WHERE (channel_group_id = $1 OR channel_id = $1) AND user_id = $2`,
		targetID, userID,
	)
	if err != nil {
		return fmt.Errorf("delete user permission override: %w", err)
	}
	if result.RowsAffected() == 0 {
		return fmt.Errorf("user permission override not found")
	}
	return nil
}

func (s *PermissionOverrideStore) DeleteAllChannelOverrides(ctx context.Context, channelID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()
	_, err := s.pool.Exec(ctx, `DELETE FROM permission_overrides WHERE channel_id = $1`, channelID)
	return err
}

func (s *PermissionOverrideStore) CopyCategoryOverridesToChannel(ctx context.Context, channelGroupID, channelID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()
	_, err := s.pool.Exec(ctx,
		`INSERT INTO permission_overrides (id, channel_id, role_id, user_id, allow, deny)
		 SELECT gen_random_uuid(), $2, po.role_id, po.user_id, po.allow, po.deny
		 FROM permission_overrides po
		 WHERE po.channel_group_id = $1
		 ON CONFLICT DO NOTHING`,
		channelGroupID, channelID,
	)
	if err != nil {
		return fmt.Errorf("copy category overrides to channel: %w", err)
	}
	return nil
}

func (s *PermissionOverrideStore) ListOverridesByTarget(ctx context.Context, targetID string) ([]*models.PermissionOverride, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT id, COALESCE(channel_group_id, ''), COALESCE(channel_id, ''), COALESCE(role_id, ''), COALESCE(user_id, ''), allow, deny
		 FROM permission_overrides
		 WHERE channel_group_id = $1 OR channel_id = $1
		 ORDER BY role_id, user_id`, targetID,
	)
	if err != nil {
		return nil, fmt.Errorf("query permission overrides: %w", err)
	}
	defer rows.Close()

	var overrides []*models.PermissionOverride
	for rows.Next() {
		var o models.PermissionOverride
		if err := rows.Scan(&o.ID, &o.ChannelGroupID, &o.ChannelID, &o.RoleID, &o.UserID, &o.Allow, &o.Deny); err != nil {
			return nil, fmt.Errorf("scan permission override: %w", err)
		}
		overrides = append(overrides, &o)
	}
	return overrides, rows.Err()
}

// GetOverridesForChannelGroups returns all role- and user-scoped overrides
// targeting each channel group, filtered to rows relevant to the given
// roleIDs / userID. Only the Group* fields of ChannelOverrides are populated;
// channel-level fields are always empty because the query targets
// channel_group_id directly. Used by ListChannelGroups to resolve a member's
// ViewChannel permission at the category level.
func (s *PermissionOverrideStore) GetOverridesForChannelGroups(ctx context.Context, groupIDs []string, roleIDs []string, userID string) (map[string]*ChannelOverrides, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	result := make(map[string]*ChannelOverrides, len(groupIDs))
	if len(groupIDs) == 0 {
		return result, nil
	}

	rows, err := s.pool.Query(ctx,
		`SELECT
		   po.channel_group_id,
		   CASE WHEN po.role_id IS NOT NULL THEN 'role' ELSE 'user' END AS kind,
		   po.allow, po.deny
		 FROM permission_overrides po
		 WHERE po.channel_group_id = ANY($1)
		   AND (
		     po.role_id = ANY($2)
		     OR po.user_id = $3
		   )`,
		groupIDs, roleIDs, userID,
	)
	if err != nil {
		return nil, fmt.Errorf("get overrides for channel groups: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var groupID, kind string
		var allow, deny int64
		if err := rows.Scan(&groupID, &kind, &allow, &deny); err != nil {
			return nil, fmt.Errorf("scan group override: %w", err)
		}
		co := result[groupID]
		if co == nil {
			co = &ChannelOverrides{}
			result[groupID] = co
		}
		ovr := permissions.Override{Allow: allow, Deny: deny}
		if kind == "role" {
			co.GroupRoleOverrides = append(co.GroupRoleOverrides, ovr)
		} else {
			co.GroupUserOverride = &ovr
		}
	}
	return result, rows.Err()
}
