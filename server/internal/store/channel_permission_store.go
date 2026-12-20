package store

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/models"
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
// recipient against it, media uses it for chat attachments, the gateway for
// live events (AccessibleChannels), and CanReadChannelHistory builds on it. It matches the chat service's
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
// A voice channel's text chat is a channel too, with the same access as the
// voice channel: the database copies every row the rule reads (privacy,
// category, overrides, members) from one to the other whenever it changes.
// See migration 1776600000_voice_text_access.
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
		return s.privateChannelAccess(ctx, channelID, q)
	}
	return s.publicChannelAccess(ctx, channelID, serverID, ownerID, channelGroupID, q)
}

// privateAccessSQL is the private half of the channel access rule: whether
// member m of server s may see its private channel c, as a channel member, the
// owner, or an administrator (through @everyone or any of their roles).
var privateAccessSQL = fmt.Sprintf(`(m.user_id = s.owner_id
		        OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.user_id = m.user_id)
		        OR EXISTS (SELECT 1 FROM roles r WHERE r.id = m.server_id AND r.permissions & %[1]d <> 0)
		        OR EXISTS (SELECT 1 FROM member_roles mr
		                   JOIN roles r ON r.id = mr.role_id AND r.server_id = mr.server_id
		                   WHERE mr.user_id = m.user_id AND mr.server_id = m.server_id
		                     AND r.permissions & %[1]d <> 0))`, permissions.Administrator)

// privateChannelAccess lists who may see a private channel.
func (s *ChannelPermissionStore) privateChannelAccess(ctx context.Context, channelID string, q accessQuery) ([]MemberPublicKey, error) {
	filtered, only := q.filter()
	rows, err := s.pool.Query(ctx,
		`SELECT m.user_id, u.signing_public_key
		 FROM channels c
		 JOIN servers s ON s.id = c.server_id
		 JOIN members m ON m.server_id = c.server_id
		 JOIN users u ON u.id = m.user_id
		 WHERE c.id = $1
		   AND ($2 = '' OR m.user_id > $2)
		   AND (NOT $4::bool OR m.user_id = ANY($5::text[]))
		   AND `+privateAccessSQL+`
		 ORDER BY m.user_id ASC
		 LIMIT $3`,
		channelID, q.cursor, q.limit, filtered, only,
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

// viewMember is a server member as the public half of the channel access rule
// sees them.
type viewMember struct {
	userID, serverID string
	owner            bool
	timedOutUntil    *time.Time
	everyonePerms    int64
	roleIDs          []string
	rolePerms        []int64 // of the roles in roleIDs that exist in the server
}

func (m *viewMember) setRolePerms(permsByRole map[string]int64) {
	for _, id := range m.roleIDs {
		if p, ok := permsByRole[id]; ok {
			m.rolePerms = append(m.rolePerms, p)
		}
	}
}

// viewOverride is one override on a channel or (group) on its category.
type viewOverride struct {
	permissions.Override
	roleID, userID *string // one is set
	group          bool
}

// canView is the public half of the channel access rule: whether the member
// has ViewChannel on a public channel, given every override on the channel and
// its category. Overrides for other roles and users are ignored.
func (m *viewMember) canView(overrides []viewOverride, nowUnix int64) bool {
	input := permissions.ResolveInput{
		EveryonePerms: m.everyonePerms,
		RolePerms:     m.rolePerms,
		IsOwner:       m.owner,
	}
	if m.timedOutUntil != nil {
		input.TimedOutUntil = m.timedOutUntil.Unix()
	}
	for _, o := range overrides {
		switch {
		case o.roleID != nil && (*o.roleID == m.serverID || slices.Contains(m.roleIDs, *o.roleID)): // @everyone shares the server's ID
			if o.group {
				input.GroupRoleOverrides = append(input.GroupRoleOverrides, o.Override)
			} else {
				input.ChannelRoleOverrides = append(input.ChannelRoleOverrides, o.Override)
			}
		case o.userID != nil && *o.userID == m.userID:
			ovr := o.Override
			if o.group {
				input.GroupUserOverride = &ovr
			} else {
				input.ChannelUserOverride = &ovr
			}
		}
	}
	return permissions.Has(permissions.ResolveEffective(input, nowUnix), permissions.ViewChannel)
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
	var overrides []viewOverride
	rows, err = s.pool.Query(ctx,
		`SELECT po.role_id, po.user_id,
		        po.channel_group_id IS NOT NULL, po.allow, po.deny
		 FROM permission_overrides po
		 WHERE po.channel_id = $1 OR po.channel_group_id = $2`,
		channelID, channelGroupID,
	)
	if err != nil {
		return nil, fmt.Errorf("lookup overrides: %w", err)
	}
	for rows.Next() {
		var o viewOverride
		if err := rows.Scan(&o.roleID, &o.userID, &o.group, &o.Allow, &o.Deny); err != nil {
			rows.Close()
			return nil, fmt.Errorf("scan override: %w", err)
		}
		overrides = append(overrides, o)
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
	if len(overrides) == 0 && permissions.Has(everyonePerms, permissions.ViewChannel) {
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
			m := viewMember{everyonePerms: everyonePerms}
			var pubKey []byte
			if err := rows.Scan(&m.userID, &m.timedOutUntil, &pubKey, &m.roleIDs); err != nil {
				rows.Close()
				return nil, fmt.Errorf("scan member: %w", err)
			}
			currentCursor = m.userID
			m.serverID, m.owner = serverID, m.userID == ownerID
			m.setRolePerms(rolePermsMap)

			if m.canView(overrides, nowUnix) {
				result = append(result, MemberPublicKey{UserID: m.userID, SigningPublicKey: pubKey})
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

// AccessibleChannels returns, for each of userIDs, the channels they have
// access to (see HasChannelAccess), each mapped to its server ID, or "" for a
// DM. With a serverID it looks at that server's channels only and skips DMs.
// A user with none is absent. Likewise the categories they can see, each mapped
// to its server ID: those where ViewChannel, resolved with the category's own
// overrides, is allowed (see the chat service's filterVisibleGroups).
//
// It is HasChannelAccess for many users and channels at once, through the same
// privateAccessSQL and canView: a handful of queries however many servers,
// channels and users there are. Any error returns no result at all.
func (s *ChannelPermissionStore) AccessibleChannels(ctx context.Context, userIDs []string, serverID string) (access, categories map[string]map[string]string, err error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	access = make(map[string]map[string]string, len(userIDs))
	categories = make(map[string]map[string]string, len(userIDs))
	grant := func(to map[string]map[string]string, userID, id, serverID string) {
		if to[userID] == nil {
			to[userID] = make(map[string]string)
		}
		to[userID][id] = serverID
	}

	// The memberships, and the roles they hold.
	members := make(map[string][]*viewMember) // by server ID
	var roleIDs []string                      // held roles, and @everyone, which shares its server's ID
	var m viewMember
	err = s.each(ctx, `SELECT m.user_id, m.server_id, m.user_id = s.owner_id, m.timed_out_until,
		        COALESCE(ARRAY_AGG(mr.role_id) FILTER (WHERE mr.role_id IS NOT NULL), '{}')
		 FROM members m
		 JOIN servers s ON s.id = m.server_id
		 LEFT JOIN member_roles mr ON mr.user_id = m.user_id AND mr.server_id = m.server_id
		 WHERE m.user_id = ANY($1) AND ($2 = '' OR m.server_id = $2)
		 GROUP BY m.user_id, m.server_id, s.owner_id, m.timed_out_until`,
		[]any{userIDs, serverID},
		[]any{&m.userID, &m.serverID, &m.owner, &m.timedOutUntil, &m.roleIDs}, func() {
			member := m
			m = viewMember{} // the next row must not share roleIDs or timedOutUntil
			members[member.serverID] = append(members[member.serverID], &member)
			roleIDs = append(roleIDs, member.roleIDs...)
		})
	if err != nil {
		return nil, nil, fmt.Errorf("lookup memberships: %w", err)
	}
	serverIDs := make([]string, 0, len(members))
	for id := range members {
		serverIDs = append(serverIDs, id)
	}
	roleIDs = append(roleIDs, serverIDs...)
	slices.Sort(roleIDs)
	roleIDs = slices.Compact(roleIDs)

	permsByRole := make(map[string]map[string]int64) // server ID -> role ID -> permissions
	var id, srv string
	var perms int64
	err = s.each(ctx, `SELECT id, server_id, permissions FROM roles WHERE id = ANY($1) AND server_id = ANY($2)`,
		[]any{roleIDs, serverIDs}, []any{&id, &srv, &perms}, func() {
			if permsByRole[srv] == nil {
				permsByRole[srv] = make(map[string]int64)
			}
			permsByRole[srv][id] = perms
		})
	if err != nil {
		return nil, nil, fmt.Errorf("lookup role permissions: %w", err)
	}
	for srv, ms := range members {
		for _, m := range ms {
			m.everyonePerms = permsByRole[srv][srv]
			m.setRolePerms(permsByRole[srv])
		}
	}

	// Public channels, with the overrides on them and on their categories.
	type channel struct{ id, serverID, groupID string }
	channels := make(map[string][]channel) // by server ID
	var channelIDs []string
	var c channel
	err = s.each(ctx, `SELECT id, server_id, COALESCE(channel_group_id, '') FROM channels
		 WHERE server_id = ANY($1) AND NOT is_private`,
		[]any{serverIDs}, []any{&c.id, &c.serverID, &c.groupID}, func() {
			channels[c.serverID] = append(channels[c.serverID], c)
			channelIDs = append(channelIDs, c.id)
		})
	if err != nil {
		return nil, nil, fmt.Errorf("lookup public channels: %w", err)
	}
	groups := make(map[string][]string) // category IDs by server ID
	var groupIDs []string
	err = s.each(ctx, `SELECT id, server_id FROM channel_groups WHERE server_id = ANY($1)`,
		[]any{serverIDs}, []any{&id, &srv}, func() {
			groups[srv] = append(groups[srv], id)
			groupIDs = append(groupIDs, id)
		})
	if err != nil {
		return nil, nil, fmt.Errorf("lookup categories: %w", err)
	}

	overrides := make(map[string][]viewOverride) // by channel or category ID
	var target string
	var o viewOverride
	err = s.each(ctx, `SELECT COALESCE(channel_id, channel_group_id), channel_group_id IS NOT NULL, role_id, user_id, allow, deny
		 FROM permission_overrides
		 WHERE (channel_id = ANY($1) OR channel_group_id = ANY($2))
		   AND (role_id = ANY($3) OR user_id = ANY($4))`,
		[]any{channelIDs, groupIDs, roleIDs, userIDs},
		[]any{&target, &o.group, &o.roleID, &o.userID, &o.Allow, &o.Deny}, func() {
			overrides[target] = append(overrides[target], o)
			o = viewOverride{}
		})
	if err != nil {
		return nil, nil, fmt.Errorf("lookup overrides: %w", err)
	}

	now := time.Now().Unix()
	for srv, ms := range members {
		for _, m := range ms {
			// Most channels have no overrides, and all of those resolve alike.
			plain := m.canView(nil, now)
			for _, c := range channels[srv] {
				can := plain
				if on, above := overrides[c.id], overrides[c.groupID]; len(on)+len(above) > 0 {
					can = m.canView(slices.Concat(above, on), now)
				}
				if can {
					grant(access, m.userID, c.id, c.serverID)
				}
			}
			for _, g := range groups[srv] {
				can := plain
				if on := overrides[g]; len(on) > 0 {
					can = m.canView(on, now)
				}
				if can {
					grant(categories, m.userID, g, srv)
				}
			}
		}
	}

	var userID string
	err = s.each(ctx, `SELECT m.user_id, c.id, c.server_id
		 FROM channels c
		 JOIN servers s ON s.id = c.server_id
		 JOIN members m ON m.server_id = c.server_id
		 WHERE c.server_id = ANY($1) AND c.is_private AND m.user_id = ANY($2)
		   AND `+privateAccessSQL,
		[]any{serverIDs, userIDs}, []any{&userID, &id, &srv}, func() { grant(access, userID, id, srv) })
	if err != nil {
		return nil, nil, fmt.Errorf("lookup private channels: %w", err)
	}

	if serverID == "" {
		err = s.each(ctx, `SELECT cm.user_id, c.id FROM channel_members cm
			 JOIN channels c ON c.id = cm.channel_id
			 WHERE cm.user_id = ANY($1) AND c.server_id IS NULL`,
			[]any{userIDs}, []any{&userID, &id}, func() { grant(access, userID, id, "") })
		if err != nil {
			return nil, nil, fmt.Errorf("lookup DMs: %w", err)
		}
	}
	return access, categories, nil
}

// each runs a query and calls fn after scanning each row into dest.
func (s *ChannelPermissionStore) each(ctx context.Context, sql string, args, dest []any, fn func()) error {
	rows, err := s.pool.Query(ctx, sql, args...)
	if err != nil {
		return err
	}
	_, err = pgx.ForEachRow(rows, dest, func() error { fn(); return nil })
	return err
}

// GetChannelsAndCategories returns those of the given channels and categories
// that still exist.
func (s *ChannelPermissionStore) GetChannelsAndCategories(ctx context.Context, channelIDs, categoryIDs []string) ([]*models.Channel, []*models.ChannelGroup, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var channels []*models.Channel
	var ch models.Channel
	err := s.each(ctx, `SELECT id, COALESCE(server_id, ''), name, type, topic, position, is_private, slow_mode_seconds, is_default, COALESCE(channel_group_id, ''), dm_status, COALESCE(dm_initiator_id, ''), content_warning, COALESCE(voice_text_channel_id, ''), permissions_synced, created_at
		 FROM channels WHERE id = ANY($1)`,
		[]any{channelIDs},
		[]any{&ch.ID, &ch.ServerID, &ch.Name, &ch.Type, &ch.Topic, &ch.Position, &ch.IsPrivate, &ch.SlowModeSeconds, &ch.IsDefault, &ch.ChannelGroupID, &ch.DMStatus, &ch.DMInitiatorID, &ch.ContentWarning, &ch.VoiceTextChannelID, &ch.PermissionsSynced, &ch.CreatedAt}, func() {
			c := ch
			ch = models.Channel{} // the next row must not share SlowModeSeconds
			channels = append(channels, &c)
		})
	if err != nil {
		return nil, nil, fmt.Errorf("query channels: %w", err)
	}
	var categories []*models.ChannelGroup
	var g models.ChannelGroup
	err = s.each(ctx, `SELECT id, server_id, name, position, created_at FROM channel_groups WHERE id = ANY($1)`,
		[]any{categoryIDs}, []any{&g.ID, &g.ServerID, &g.Name, &g.Position, &g.CreatedAt}, func() {
			c := g
			categories = append(categories, &c)
		})
	if err != nil {
		return nil, nil, fmt.Errorf("query categories: %w", err)
	}
	return channels, categories, nil
}
