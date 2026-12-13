package store

import (
	"context"
	"fmt"
	"time"
)

// KeyLeak is a private channel whose key envelopes include users without
// channel access (see HasChannelAccess): who they are, and whether one of
// them holds the current key version, in which case the key must be rotated.
type KeyLeak struct {
	ServerID       string
	ChannelID      string
	ChannelName    string
	CurrentVersion int // 0 if the channel has no channel_key_versions row
	Users          []KeyLeakUser
}

// KeyLeakUser is one user who holds envelopes they shouldn't.
type KeyLeakUser struct {
	UserID   string
	Username string
	Versions []int
}

// NeedsRotation reports whether a user without access holds the current key.
func (l KeyLeak) NeedsRotation() bool {
	for _, u := range l.Users {
		for _, v := range u.Versions {
			if v >= l.CurrentVersion {
				return true
			}
		}
	}
	return false
}

// FindPrivateChannelKeyLeaks lists the private channels whose key envelopes
// include users without channel access. Before the key service checked
// recipients against channel access, a role or override change could wrap a
// private channel's key for the whole server.
func (s *ChannelPermissionStore) FindPrivateChannelKeyLeaks(ctx context.Context) ([]KeyLeak, error) {
	return s.privateChannelKeyLeaks(ctx, false)
}

// DeletePrivateChannelKeyLeaks deletes the envelopes FindPrivateChannelKeyLeaks
// reports, rechecking access channel by channel just before each delete, and
// returns what it deleted. Deleting doesn't take the key back from anyone
// who already fetched it; rotate the key of each leak that NeedsRotation.
func (s *ChannelPermissionStore) DeletePrivateChannelKeyLeaks(ctx context.Context) ([]KeyLeak, error) {
	return s.privateChannelKeyLeaks(ctx, true)
}

func (s *ChannelPermissionStore) privateChannelKeyLeaks(ctx context.Context, del bool) ([]KeyLeak, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT c.server_id, c.id, c.name, COALESCE(v.current_version, 0),
		        e.user_id, u.username, ARRAY_AGG(e.key_version ORDER BY e.key_version)
		   FROM channel_key_envelopes e
		   JOIN channels c ON c.id = e.channel_id
		   JOIN users u ON u.id = e.user_id
		   LEFT JOIN channel_key_versions v ON v.channel_id = c.id
		  WHERE c.is_private AND c.server_id IS NOT NULL
		  GROUP BY c.server_id, c.id, c.name, v.current_version, e.user_id, u.username
		  ORDER BY c.server_id, c.id, e.user_id`)
	if err != nil {
		return nil, fmt.Errorf("list private channel envelopes: %w", err)
	}
	var channels []KeyLeak
	for rows.Next() {
		var l KeyLeak
		var u KeyLeakUser
		var versions []int32
		if err := rows.Scan(&l.ServerID, &l.ChannelID, &l.ChannelName, &l.CurrentVersion, &u.UserID, &u.Username, &versions); err != nil {
			rows.Close()
			return nil, fmt.Errorf("scan private channel envelope: %w", err)
		}
		for _, v := range versions {
			u.Versions = append(u.Versions, int(v))
		}
		if n := len(channels); n == 0 || channels[n-1].ChannelID != l.ChannelID {
			channels = append(channels, l)
		}
		last := &channels[len(channels)-1]
		last.Users = append(last.Users, u)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate private channel envelopes: %w", err)
	}

	var leaks []KeyLeak
	for _, ch := range channels {
		holders := make([]string, len(ch.Users))
		for i, u := range ch.Users {
			holders[i] = u.UserID
		}
		allowed, err := s.FilterChannelAccess(ctx, ch.ChannelID, holders)
		if err != nil {
			return nil, fmt.Errorf("check access in %s: %w", ch.ChannelID, err)
		}
		leak := ch
		leak.Users = nil
		var leaked []string
		for _, u := range ch.Users {
			if !allowed[u.UserID] {
				leak.Users = append(leak.Users, u)
				leaked = append(leaked, u.UserID)
			}
		}
		if len(leaked) == 0 {
			continue
		}
		if del {
			if _, err := s.pool.Exec(ctx,
				`DELETE FROM channel_key_envelopes WHERE channel_id = $1 AND user_id = ANY($2)`,
				ch.ChannelID, leaked); err != nil {
				return leaks, fmt.Errorf("delete envelopes in %s: %w", ch.ChannelID, err)
			}
		}
		leaks = append(leaks, leak)
	}
	return leaks, nil
}
