package store

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/permissions"
)

// ChannelPermissionStore implements ChannelPermissionChecker using the full
// permissions.ResolveEffective algorithm. It queries the same Postgres tables
// used by the chat service (servers, members, roles, permission_overrides)
// to avoid divergence from the canonical permission resolution.
type ChannelPermissionStore struct {
	pool *pgxpool.Pool
}

func NewChannelPermissionStore(pool *pgxpool.Pool) *ChannelPermissionStore {
	return &ChannelPermissionStore{pool: pool}
}

// Channel access is the one rule for who may see a channel's messages and
// hold its key. The key service checks every key operation and every envelope
// recipient against it, media uses it for chat attachments, and
// CanReadChannelHistory builds on it. It matches the chat service's
// requireChannelAccess:
//
//   - a public server channel: server members with ViewChannel, resolved from
//     @everyone, roles, and category and channel overrides;
//   - a private server channel: server members who are channel members, plus
//     the server owner and administrators. Overrides don't widen it: a role
//     override that allows ViewChannel or a missing @everyone deny (after
//     "Sync permissions", say) gives no access;
//   - a DM or group DM: its participants.
//
// A timeout never changes it: it neither grants nor removes ViewChannel.

// HasChannelAccess reports whether the user may see the channel and hold its
// key. Fails closed: any query error returns false.
func (s *ChannelPermissionStore) HasChannelAccess(ctx context.Context, userID, channelID string) (bool, error) {
	got, err := s.channelAccess(ctx, channelID, accessQuery{only: []string{userID}})
	if err != nil {
		return false, err
	}
	return len(got) == 1 && got[0].UserID == userID, nil
}

// FilterChannelAccess returns which of userIDs have channel access, each once.
func (s *ChannelPermissionStore) FilterChannelAccess(ctx context.Context, channelID string, userIDs []string) (map[string]bool, error) {
	allowed := make(map[string]bool, len(userIDs))
	if len(userIDs) == 0 {
		return allowed, nil
	}
	got, err := s.channelAccess(ctx, channelID, accessQuery{only: userIDs})
	if err != nil {
		return nil, err
	}
	for _, m := range got {
		allowed[m.UserID] = true
	}
	return allowed, nil
}

// ListChannelAccessMembers returns, a page at a time, the users with channel
// access and their signing public keys: who a channel key is wrapped for.
// cursor is the last user_id of the previous page ("" for the first); limit
// is capped at 1001, so a caller serving pages of 1000 can ask for one more
// row to learn whether another page follows.
func (s *ChannelPermissionStore) ListChannelAccessMembers(ctx context.Context, channelID, cursor string, limit int) ([]MemberPublicKey, error) {
	if limit <= 0 || limit > 1001 {
		limit = 1001
	}
	return s.channelAccess(ctx, channelID, accessQuery{cursor: cursor, limit: limit})
}

// CanReadChannelHistory reports whether the user may read a server channel's
// history right now: channel access and ReadMessageHistory. It is false for
// DMs. It is uncached on purpose; Space downloads use it so a revoked reader
// loses access at once.
func (s *ChannelPermissionStore) CanReadChannelHistory(ctx context.Context, userID, channelID string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	effective, isDM, err := s.resolveEffective(ctx, userID, channelID, false)
	if err != nil || isDM || !permissions.Has(effective, permissions.ReadMessageHistory) {
		return false, err
	}
	return s.HasChannelAccess(ctx, userID, channelID)
}

// EffectivePermissions returns a user's permissions in a server channel:
// @everyone, roles, category and channel overrides, and timeouts. A member of
// a private channel is let past its @everyone ViewChannel deny, as a channel
// role allow would, since adding someone to the channel is what grants them
// sight of it; a user override denying ViewChannel still wins. A DM or a
// non-member gets 0.
func (s *ChannelPermissionStore) EffectivePermissions(ctx context.Context, userID, channelID string) (int64, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	effective, isDM, err := s.resolveEffective(ctx, userID, channelID, true)
	if err != nil || isDM {
		return 0, err
	}
	return effective, nil
}

// resolveEffective computes a user's effective permissions in a channel.
// For a DM channel (no channels row) it returns isDM with effective set to
// ViewChannel when the user participates and 0 otherwise. With
// membersSeePrivate, membership of a private channel counts as a channel role
// override allowing ViewChannel.
func (s *ChannelPermissionStore) resolveEffective(ctx context.Context, userID, channelID string, membersSeePrivate bool) (effective int64, isDM bool, err error) {

	// 1. Get channel metadata + server owner in a single query.
	var serverID string
	var channelGroupID *string
	var ownerID string
	var privateMember bool
	err = s.pool.QueryRow(ctx,
		`SELECT c.server_id, c.channel_group_id, s.owner_id,
		        c.is_private AND EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.user_id = $2)
		 FROM channels c
		 JOIN servers s ON s.id = c.server_id
		 WHERE c.id = $1`,
		channelID, userID,
	).Scan(&serverID, &channelGroupID, &ownerID, &privateMember)
	if err != nil {
		if err == pgx.ErrNoRows {
			// DM channels don't have a row in channels -- check channel_members.
			ok, dmErr := s.isDMParticipant(ctx, channelID, userID)
			if ok {
				return permissions.ViewChannel, true, dmErr
			}
			return 0, true, dmErr
		}
		return 0, false, fmt.Errorf("lookup channel server: %w", err)
	}

	// Owner bypass -- all permissions.
	if ownerID == userID {
		return permissions.AllPermissions, false, nil
	}

	// 2. Get member record (role IDs via member_roles join + timed_out_until)
	//    and @everyone role permissions in a single query.
	var roleIDs []string
	var timedOutUntil *time.Time
	var everyonePerms int64
	err = s.pool.QueryRow(ctx,
		`SELECT COALESCE(ARRAY_AGG(mr.role_id) FILTER (WHERE mr.role_id IS NOT NULL), '{}'),
		        m.timed_out_until,
		        COALESCE((SELECT permissions FROM roles WHERE id = $2), 0)
		 FROM members m
		 LEFT JOIN member_roles mr ON mr.user_id = m.user_id AND mr.server_id = m.server_id
		 WHERE m.user_id = $1 AND m.server_id = $2
		 GROUP BY m.user_id, m.server_id, m.timed_out_until`,
		userID, serverID,
	).Scan(&roleIDs, &timedOutUntil, &everyonePerms)
	if err != nil {
		if err == pgx.ErrNoRows {
			return 0, false, nil // Not a server member -- no access.
		}
		return 0, false, fmt.Errorf("lookup member: %w", err)
	}

	// 3. Get permissions for the member's assigned roles.
	var rolePerms []int64
	if len(roleIDs) > 0 {
		rows, err := s.pool.Query(ctx,
			`SELECT permissions FROM roles WHERE id = ANY($1) AND server_id = $2`,
			roleIDs, serverID,
		)
		if err != nil {
			return 0, false, fmt.Errorf("lookup role permissions: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var p int64
			if err := rows.Scan(&p); err != nil {
				return 0, false, fmt.Errorf("scan role permission: %w", err)
			}
			rolePerms = append(rolePerms, p)
		}
		if err := rows.Err(); err != nil {
			return 0, false, fmt.Errorf("iterate role permissions: %w", err)
		}
	}

	// 4. Build ResolveInput.
	var timedOutUnix int64
	if timedOutUntil != nil {
		timedOutUnix = timedOutUntil.Unix()
	}

	input := permissions.ResolveInput{
		EveryonePerms: everyonePerms,
		RolePerms:     rolePerms,
		IsOwner:       false, // Already handled above.
		TimedOutUntil: timedOutUnix,
	}

	// 5. Get all role overrides for the channel and its category
	//    in a single query, matching the chat service's resolvePermissions.
	allRoleIDs := append([]string{serverID}, roleIDs...)
	overrides, err := s.getAllOverrides(ctx, channelID, channelGroupID, allRoleIDs, userID)
	if err != nil {
		return 0, false, fmt.Errorf("lookup overrides: %w", err)
	}
	input.GroupRoleOverrides = overrides.GroupRoleOverrides
	input.ChannelRoleOverrides = overrides.ChannelRoleOverrides
	if membersSeePrivate && privateMember {
		input.ChannelRoleOverrides = append(input.ChannelRoleOverrides, permissions.Override{Allow: permissions.ViewChannel})
	}
	input.GroupUserOverride = overrides.GroupUserOverride
	input.ChannelUserOverride = overrides.ChannelUserOverride

	// 6. Resolve.
	return permissions.ResolveEffective(input, time.Now().Unix()), false, nil
}

type resolvedOverrides struct {
	GroupRoleOverrides   []permissions.Override
	ChannelRoleOverrides []permissions.Override
	GroupUserOverride    *permissions.Override
	ChannelUserOverride  *permissions.Override
}

// getAllOverrides fetches role overrides and user overrides from
// permission_overrides for the channel and its channel_group (category)
// in a single query.
func (s *ChannelPermissionStore) getAllOverrides(ctx context.Context, channelID string, channelGroupID *string, roleIDs []string, userID string) (*resolvedOverrides, error) {
	result := &resolvedOverrides{}

	rows, err := s.pool.Query(ctx,
		`SELECT
		   CASE WHEN po.channel_group_id IS NOT NULL THEN 'group' ELSE 'channel' END AS scope,
		   CASE WHEN po.role_id IS NOT NULL THEN 'role' ELSE 'user' END AS kind,
		   po.allow, po.deny
		 FROM permission_overrides po
		 WHERE (
		     po.channel_id = $1
		     OR po.channel_group_id = $3
		   )
		   AND (
		     po.role_id = ANY($2)
		     OR po.user_id = $4
		   )`,
		channelID, roleIDs, channelGroupID, userID,
	)
	if err != nil {
		return nil, fmt.Errorf("get overrides: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var scope, kind string
		var allow, deny int64
		if err := rows.Scan(&scope, &kind, &allow, &deny); err != nil {
			return nil, fmt.Errorf("scan override: %w", err)
		}

		ovr := permissions.Override{Allow: allow, Deny: deny}
		if kind == "role" {
			if scope == "group" {
				result.GroupRoleOverrides = append(result.GroupRoleOverrides, ovr)
			} else {
				result.ChannelRoleOverrides = append(result.ChannelRoleOverrides, ovr)
			}
		} else {
			if scope == "group" {
				result.GroupUserOverride = &ovr
			} else {
				result.ChannelUserOverride = &ovr
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate overrides: %w", err)
	}

	return result, nil
}

// MemberPublicKey holds a user ID and their optional signing public key.
type MemberPublicKey struct {
	UserID           string
	SigningPublicKey []byte // nil if no key registered
}

// accessQuery selects whose channel access to resolve: either a page of the
// server's members (cursor, limit) or only the given users.
type accessQuery struct {
	cursor string
	limit  int
	only   []string
}

// filter returns the SQL arguments for "m.user_id = ANY(only)" when only is set.
func (q accessQuery) filter() (bool, []string) {
	return q.only != nil, q.only
}

// channelAccess applies the channel access rule (see HasChannelAccess) and
// returns the users who pass, ordered by user ID.
func (s *ChannelPermissionStore) channelAccess(ctx context.Context, channelID string, q accessQuery) ([]MemberPublicKey, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	if q.only != nil {
		seen := make(map[string]bool, len(q.only))
		unique := make([]string, 0, len(q.only))
		for _, id := range q.only {
			if !seen[id] {
				seen[id] = true
				unique = append(unique, id)
			}
		}
		q.only, q.cursor, q.limit = unique, "", len(unique)
	}

	var serverID, ownerID string
	var channelGroupID *string
	var private bool
	err := s.pool.QueryRow(ctx,
		`SELECT c.server_id, c.channel_group_id, s.owner_id, c.is_private
		 FROM channels c
		 JOIN servers s ON s.id = c.server_id
		 WHERE c.id = $1`,
		channelID,
	).Scan(&serverID, &channelGroupID, &ownerID, &private)
	if err != nil {
		if err == pgx.ErrNoRows {
			// DM channels have no channels row: their participants.
			return s.listDMParticipantKeys(ctx, channelID, q)
		}
		return nil, fmt.Errorf("lookup channel server: %w", err)
	}
	if private {
		return s.privateChannelAccess(ctx, channelID, serverID, ownerID, q)
	}
	return s.publicChannelAccess(ctx, channelID, serverID, ownerID, channelGroupID, q)
}

// privateChannelAccess lists the server members who are channel members, the
// owner, or administrators (through @everyone or any of their roles).
func (s *ChannelPermissionStore) privateChannelAccess(ctx context.Context, channelID, serverID, ownerID string, q accessQuery) ([]MemberPublicKey, error) {
	filtered, only := q.filter()
	rows, err := s.pool.Query(ctx,
		`SELECT m.user_id, u.signing_public_key
		 FROM members m
		 JOIN users u ON u.id = m.user_id
		 WHERE m.server_id = $1
		   AND ($3 = '' OR m.user_id > $3)
		   AND (NOT $5::bool OR m.user_id = ANY($6::text[]))
		   AND (m.user_id = $7
		        OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = $2 AND cm.user_id = m.user_id)
		        OR EXISTS (SELECT 1 FROM roles r WHERE r.id = $1 AND r.permissions & $8 <> 0)
		        OR EXISTS (SELECT 1 FROM member_roles mr
		                   JOIN roles r ON r.id = mr.role_id AND r.server_id = mr.server_id
		                   WHERE mr.user_id = m.user_id AND mr.server_id = m.server_id
		                     AND r.permissions & $8 <> 0))
		 ORDER BY m.user_id ASC
		 LIMIT $4`,
		serverID, channelID, q.cursor, q.limit, filtered, only, ownerID, permissions.Administrator,
	)
	if err != nil {
		return nil, fmt.Errorf("list private channel access: %w", err)
	}
	defer rows.Close()

	var result []MemberPublicKey
	for rows.Next() {
		var mk MemberPublicKey
		if err := rows.Scan(&mk.UserID, &mk.SigningPublicKey); err != nil {
			return nil, fmt.Errorf("scan private channel access: %w", err)
		}
		result = append(result, mk)
	}
	return result, rows.Err()
}

// publicChannelAccess lists the server members with ViewChannel on a public
// channel.
func (s *ChannelPermissionStore) publicChannelAccess(ctx context.Context, channelID, serverID, ownerID string, channelGroupID *string, q accessQuery) ([]MemberPublicKey, error) {
	limit := q.limit
	filtered, only := q.filter()
	if limit == 0 {
		return nil, nil
	}

	// 1. Get @everyone permissions.
	var everyonePerms int64
	err := s.pool.QueryRow(ctx,
		`SELECT COALESCE(permissions, 0) FROM roles WHERE id = $1`,
		serverID,
	).Scan(&everyonePerms)
	if err != nil && err != pgx.ErrNoRows {
		return nil, fmt.Errorf("lookup everyone perms: %w", err)
	}

	// 2. Get ALL roles and their permissions for this server (for lookup).
	rolePermsMap := make(map[string]int64)
	rows, err := s.pool.Query(ctx,
		`SELECT id, permissions FROM roles WHERE server_id = $1 AND id != $1`,
		serverID,
	)
	if err != nil {
		return nil, fmt.Errorf("lookup server roles: %w", err)
	}
	for rows.Next() {
		var id string
		var p int64
		if err := rows.Scan(&id, &p); err != nil {
			rows.Close()
			return nil, fmt.Errorf("scan role: %w", err)
		}
		rolePermsMap[id] = p
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate roles: %w", err)
	}

	// 3. Get ALL overrides (role + user) for this channel and its category.
	//    Role overrides are matched per-member by role ID.
	//    User overrides are matched per-member by user ID.
	type roleOverride struct {
		RoleID string
		Scope  string // "group" or "channel"
		Allow  int64
		Deny   int64
	}
	type userOverride struct {
		Scope string // "group" or "channel"
		Allow int64
		Deny  int64
	}
	var allRoleOverrides []roleOverride
	userOverridesMap := make(map[string][]userOverride) // user_id -> overrides
	rows, err = s.pool.Query(ctx,
		`SELECT po.role_id, po.user_id,
		        CASE WHEN po.channel_group_id IS NOT NULL THEN 'group' ELSE 'channel' END AS scope,
		        po.allow, po.deny
		 FROM permission_overrides po
		 WHERE po.channel_id = $1 OR po.channel_group_id = $2`,
		channelID, channelGroupID,
	)
	if err != nil {
		return nil, fmt.Errorf("lookup overrides: %w", err)
	}
	for rows.Next() {
		var roleID, userID *string
		var scope string
		var allow, deny int64
		if err := rows.Scan(&roleID, &userID, &scope, &allow, &deny); err != nil {
			rows.Close()
			return nil, fmt.Errorf("scan override: %w", err)
		}
		if roleID != nil {
			allRoleOverrides = append(allRoleOverrides, roleOverride{
				RoleID: *roleID, Scope: scope, Allow: allow, Deny: deny,
			})
		} else if userID != nil {
			userOverridesMap[*userID] = append(userOverridesMap[*userID], userOverride{
				Scope: scope, Allow: allow, Deny: deny,
			})
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate overrides: %w", err)
	}

	// Fast path: public channel with no overrides — all members have ViewChannel.
	// When there are no role/user overrides and @everyone already grants ViewChannel,
	// every member (including timed-out ones: a timeout keeps ViewChannel) passes the
	// permission check. Skip the expensive per-member ResolveEffective loop and
	// run a simple paginated query instead. This avoids O(M * O) in-memory
	// filtering that would timeout for large servers (125k+ members).
	if len(allRoleOverrides) == 0 && len(userOverridesMap) == 0 && permissions.Has(everyonePerms, permissions.ViewChannel) {
		rows, err = s.pool.Query(ctx,
			`SELECT m.user_id, u.signing_public_key
			 FROM members m
			 JOIN users u ON u.id = m.user_id
			 WHERE m.server_id = $1 AND ($2 = '' OR m.user_id > $2)
			   AND (NOT $4::bool OR m.user_id = ANY($5::text[]))
			 ORDER BY m.user_id ASC
			 LIMIT $3`,
			serverID, q.cursor, limit, filtered, only,
		)
		if err != nil {
			return nil, fmt.Errorf("list members fast path: %w", err)
		}
		defer rows.Close()

		var result []MemberPublicKey
		for rows.Next() {
			var mk MemberPublicKey
			if err := rows.Scan(&mk.UserID, &mk.SigningPublicKey); err != nil {
				return nil, fmt.Errorf("scan member fast path: %w", err)
			}
			result = append(result, mk)
		}
		if err := rows.Err(); err != nil {
			return nil, fmt.Errorf("iterate members fast path: %w", err)
		}
		return result, nil
	}

	// 4. Get paginated members with their roles and public keys.
	//    We fetch more than `limit` to account for members who won't pass ViewChannel.
	//    Process in batches until we have enough results.
	var result []MemberPublicKey
	currentCursor := q.cursor
	nowUnix := time.Now().Unix()

	for len(result) < limit {
		// Fetch a batch of members (3x limit to reduce round-trips).
		fetchSize := limit * 3
		if fetchSize > 3000 {
			fetchSize = 3000
		}

		rows, err = s.pool.Query(ctx,
			`SELECT m.user_id, m.timed_out_until, u.signing_public_key,
			        COALESCE(ARRAY_AGG(mr.role_id) FILTER (WHERE mr.role_id IS NOT NULL), '{}')
			 FROM members m
			 JOIN users u ON u.id = m.user_id
			 LEFT JOIN member_roles mr ON mr.user_id = m.user_id AND mr.server_id = m.server_id
			 WHERE m.server_id = $1 AND ($2 = '' OR m.user_id > $2)
			   AND (NOT $4::bool OR m.user_id = ANY($5::text[]))
			 GROUP BY m.user_id, m.timed_out_until, u.signing_public_key
			 ORDER BY m.user_id ASC
			 LIMIT $3`,
			serverID, currentCursor, fetchSize, filtered, only,
		)
		if err != nil {
			return nil, fmt.Errorf("list members: %w", err)
		}

		rowCount := 0
		for rows.Next() {
			rowCount++
			var userID string
			var timedOutUntil *time.Time
			var pubKey []byte
			var memberRoleIDs []string
			if err := rows.Scan(&userID, &timedOutUntil, &pubKey, &memberRoleIDs); err != nil {
				rows.Close()
				return nil, fmt.Errorf("scan member: %w", err)
			}
			currentCursor = userID

			// Owner always has ViewChannel.
			if userID == ownerID {
				result = append(result, MemberPublicKey{UserID: userID, SigningPublicKey: pubKey})
				if len(result) >= limit {
					break
				}
				continue
			}

			// Build role permissions for this member.
			var rolePerms []int64
			for _, rid := range memberRoleIDs {
				if p, ok := rolePermsMap[rid]; ok {
					rolePerms = append(rolePerms, p)
				}
			}

			// Build overrides for this member's roles.
			memberRoleSet := make(map[string]bool, len(memberRoleIDs)+1)
			memberRoleSet[serverID] = true // @everyone
			for _, rid := range memberRoleIDs {
				memberRoleSet[rid] = true
			}

			var groupOverrides, channelOverrides []permissions.Override
			for _, ro := range allRoleOverrides {
				if !memberRoleSet[ro.RoleID] {
					continue
				}
				ovr := permissions.Override{Allow: ro.Allow, Deny: ro.Deny}
				if ro.Scope == "group" {
					groupOverrides = append(groupOverrides, ovr)
				} else {
					channelOverrides = append(channelOverrides, ovr)
				}
			}

			// Look up user-level overrides for this specific member.
			var groupUserOverride, channelUserOverride *permissions.Override
			if uovrs, ok := userOverridesMap[userID]; ok {
				for i := range uovrs {
					ovr := permissions.Override{Allow: uovrs[i].Allow, Deny: uovrs[i].Deny}
					if uovrs[i].Scope == "group" {
						groupUserOverride = &ovr
					} else {
						channelUserOverride = &ovr
					}
				}
			}

			var timedOutUnix int64
			if timedOutUntil != nil {
				timedOutUnix = timedOutUntil.Unix()
			}

			input := permissions.ResolveInput{
				EveryonePerms:        everyonePerms,
				RolePerms:            rolePerms,
				TimedOutUntil:        timedOutUnix,
				GroupRoleOverrides:   groupOverrides,
				ChannelRoleOverrides: channelOverrides,
				GroupUserOverride:    groupUserOverride,
				ChannelUserOverride:  channelUserOverride,
			}

			effective := permissions.ResolveEffective(input, nowUnix)
			if permissions.Has(effective, permissions.ViewChannel) {
				result = append(result, MemberPublicKey{UserID: userID, SigningPublicKey: pubKey})
				if len(result) >= limit {
					break
				}
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, fmt.Errorf("iterate members: %w", err)
		}

		// If we fetched fewer rows than fetchSize, no more members exist.
		if rowCount < fetchSize {
			break
		}
	}

	return result, nil
}

// listDMParticipantKeys returns DM channel members with their public keys.
func (s *ChannelPermissionStore) listDMParticipantKeys(ctx context.Context, channelID string, q accessQuery) ([]MemberPublicKey, error) {
	filtered, only := q.filter()
	limit := q.limit
	if limit <= 0 {
		limit = 1000
	}
	rows, err := s.pool.Query(ctx,
		`SELECT cm.user_id, u.signing_public_key
		 FROM channel_members cm
		 JOIN users u ON u.id = cm.user_id
		 WHERE cm.channel_id = $1
		   AND ($2 = '' OR cm.user_id > $2)
		   AND (NOT $4::bool OR cm.user_id = ANY($5::text[]))
		 ORDER BY cm.user_id ASC
		 LIMIT $3`,
		channelID, q.cursor, limit, filtered, only,
	)
	if err != nil {
		return nil, fmt.Errorf("list DM participant keys: %w", err)
	}
	defer rows.Close()

	var result []MemberPublicKey
	for rows.Next() {
		var mk MemberPublicKey
		if err := rows.Scan(&mk.UserID, &mk.SigningPublicKey); err != nil {
			return nil, fmt.Errorf("scan DM participant: %w", err)
		}
		result = append(result, mk)
	}
	return result, rows.Err()
}

// GetChannelServerID returns the server ID that owns the given channel.
// Returns ErrNotFound for DM channels (which have no row in the channels table).
func (s *ChannelPermissionStore) GetChannelServerID(ctx context.Context, channelID string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	var serverID string
	err := s.pool.QueryRow(ctx,
		`SELECT server_id FROM channels WHERE id = $1`,
		channelID,
	).Scan(&serverID)
	if err != nil {
		if err == pgx.ErrNoRows {
			return "", ErrNotFound
		}
		return "", fmt.Errorf("get channel server ID: %w", err)
	}
	return serverID, nil
}

// isDMParticipant checks if the user is a member of a DM channel.
func (s *ChannelPermissionStore) isDMParticipant(ctx context.Context, channelID, userID string) (bool, error) {
	var exists bool
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM channel_members WHERE channel_id = $1 AND user_id = $2)`,
		channelID, userID,
	).Scan(&exists)
	if err != nil {
		return false, fmt.Errorf("check dm participation: %w", err)
	}
	return exists, nil
}

// AccessibleChannels returns every channel the user has channel access to
// (see HasChannelAccess): server channels by that rule, plus the DMs and
// group DMs they take part in. It answers for all of the user's servers in
// a fixed number of queries, so the gateway can use it to decide which
// channels' live events a connection receives.
func (s *ChannelPermissionStore) AccessibleChannels(ctx context.Context, userID string) ([]string, error) {
	return accessibleChannels(ctx, s.pool, userID)
}

func accessibleChannels(ctx context.Context, pool *pgxpool.Pool, userID string) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	// The user's memberships: owner, timeout and the permissions of
	// @everyone and each role they hold.
	type membership struct {
		ownerID       string
		roleIDs       []string // @everyone (the server ID) first
		perms         permissions.ResolveInput
		administrator bool
	}
	servers := make(map[string]*membership)
	rows, err := pool.Query(ctx,
		`SELECT m.server_id, s.owner_id, m.timed_out_until,
		        COALESCE((SELECT permissions FROM roles WHERE id = m.server_id), 0),
		        COALESCE(ARRAY_AGG(r.id) FILTER (WHERE r.id IS NOT NULL), '{}'),
		        COALESCE(ARRAY_AGG(r.permissions) FILTER (WHERE r.id IS NOT NULL), '{}')
		 FROM members m
		 JOIN servers s ON s.id = m.server_id
		 LEFT JOIN member_roles mr ON mr.user_id = m.user_id AND mr.server_id = m.server_id
		 LEFT JOIN roles r ON r.id = mr.role_id AND r.server_id = mr.server_id
		 WHERE m.user_id = $1
		 GROUP BY m.server_id, s.owner_id, m.timed_out_until`,
		userID,
	)
	if err != nil {
		return nil, fmt.Errorf("list memberships: %w", err)
	}
	for rows.Next() {
		var serverID string
		var timedOutUntil *time.Time
		m := &membership{}
		var roleIDs []string
		if err := rows.Scan(&serverID, &m.ownerID, &timedOutUntil, &m.perms.EveryonePerms, &roleIDs, &m.perms.RolePerms); err != nil {
			rows.Close()
			return nil, fmt.Errorf("scan membership: %w", err)
		}
		if timedOutUntil != nil {
			m.perms.TimedOutUntil = timedOutUntil.Unix()
		}
		m.roleIDs = append([]string{serverID}, roleIDs...)
		base := m.perms.EveryonePerms
		for _, p := range m.perms.RolePerms {
			base |= p
		}
		m.administrator = permissions.Has(base, permissions.Administrator)
		servers[serverID] = m
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate memberships: %w", err)
	}

	serverIDs := make([]string, 0, len(servers))
	var allRoleIDs []string
	for id, m := range servers {
		serverIDs = append(serverIDs, id)
		allRoleIDs = append(allRoleIDs, m.roleIDs...)
	}

	// Overrides that apply to the user in those servers: on their roles,
	// @everyone included, or on them, keyed by channel or category.
	type scoped struct{ role, user []permissions.Override }
	overrides := make(map[string]*scoped) // channel or category ID -> overrides
	if len(serverIDs) > 0 {
		rows, err = pool.Query(ctx,
			`SELECT COALESCE(po.channel_id, po.channel_group_id), po.role_id IS NOT NULL, po.allow, po.deny
			 FROM permission_overrides po
			 WHERE (po.role_id = ANY($2) OR po.user_id = $1)
			   AND (po.channel_id IN (SELECT id FROM channels WHERE server_id = ANY($3))
			        OR po.channel_group_id IN (SELECT id FROM channel_groups WHERE server_id = ANY($3)))`,
			userID, allRoleIDs, serverIDs,
		)
		if err != nil {
			return nil, fmt.Errorf("list overrides: %w", err)
		}
		for rows.Next() {
			var target string
			var isRole bool
			var o permissions.Override
			if err := rows.Scan(&target, &isRole, &o.Allow, &o.Deny); err != nil {
				rows.Close()
				return nil, fmt.Errorf("scan override: %w", err)
			}
			sc := overrides[target]
			if sc == nil {
				sc = &scoped{}
				overrides[target] = sc
			}
			if isRole {
				sc.role = append(sc.role, o)
			} else {
				sc.user = append(sc.user, o)
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, fmt.Errorf("iterate overrides: %w", err)
		}
	}
	userOverride := func(target string) *permissions.Override {
		if sc := overrides[target]; sc != nil && len(sc.user) > 0 {
			return &sc.user[0] // one user override per target
		}
		return nil
	}
	roleOverrides := func(target string) []permissions.Override {
		if sc := overrides[target]; sc != nil {
			return sc.role
		}
		return nil
	}

	// Every channel in those servers, plus the user's DMs.
	rows, err = pool.Query(ctx,
		`SELECT c.id, COALESCE(c.server_id, ''), COALESCE(c.channel_group_id, ''), c.is_private,
		        EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.user_id = $1)
		 FROM channels c
		 WHERE c.server_id = ANY($2)
		 UNION ALL
		 SELECT c.id, '', '', false, true
		 FROM channels c
		 JOIN channel_members cm ON cm.channel_id = c.id
		 WHERE cm.user_id = $1 AND c.type IN (3, 4)`,
		userID, serverIDs,
	)
	if err != nil {
		return nil, fmt.Errorf("list channels: %w", err)
	}
	defer rows.Close()

	nowUnix := time.Now().Unix()
	var result []string
	for rows.Next() {
		var channelID, serverID, groupID string
		var private, channelMember bool
		if err := rows.Scan(&channelID, &serverID, &groupID, &private, &channelMember); err != nil {
			return nil, fmt.Errorf("scan channel: %w", err)
		}
		m := servers[serverID]
		var ok bool
		switch {
		case m == nil: // a DM or group DM the user takes part in
			ok = serverID == "" && channelMember
		case m.ownerID == userID:
			ok = true
		case private:
			ok = channelMember || m.administrator
		default:
			in := m.perms
			in.GroupRoleOverrides = roleOverrides(groupID)
			in.ChannelRoleOverrides = roleOverrides(channelID)
			in.GroupUserOverride = userOverride(groupID)
			in.ChannelUserOverride = userOverride(channelID)
			ok = permissions.Has(permissions.ResolveEffective(in, nowUnix), permissions.ViewChannel)
		}
		if ok {
			result = append(result, channelID)
		}
	}
	return result, rows.Err()
}
