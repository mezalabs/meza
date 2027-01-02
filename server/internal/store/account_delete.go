package store

import (
	"context"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
)

// DeletedDisplayName is the name a deleted account goes by.
const DeletedDisplayName = "Deleted User"

// DeletedUsername is a deleted account's username: unique, and longer than
// any username an account can register (validateUsername), so it is never
// taken or confused with one.
func DeletedUsername(userID string) string {
	return "deleted_user_" + strings.ToLower(userID)
}

// OwnedServer names a server the user still owns.
type OwnedServer struct {
	ID   string
	Name string
}

// OwnsServersError refuses to delete an account that still owns servers.
// Its message is for the user (the app capitalizes it and adds the stop).
type OwnsServersError struct {
	Servers []OwnedServer
}

func (e *OwnsServersError) Error() string {
	names := make([]string, len(e.Servers))
	for i, s := range e.Servers {
		names[i] = fmt.Sprintf("%s (%s)", s.Name, s.ID)
	}
	noun := "servers"
	if len(e.Servers) == 1 {
		noun = "server"
	}
	return fmt.Sprintf("you still own %d %s: %s; transfer ownership of each or delete it first",
		len(e.Servers), noun, strings.Join(names, ", "))
}

// refuseIfOwnsServers returns *OwnsServersError while userID owns a server.
func refuseIfOwnsServers(ctx context.Context, db interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, userID string) error {
	rows, err := db.Query(ctx, `SELECT id, name FROM servers WHERE owner_id = $1 ORDER BY name, id`, userID)
	if err != nil {
		return fmt.Errorf("list owned servers: %w", err)
	}
	owned, err := pgx.CollectRows(rows, pgx.RowToStructByPos[OwnedServer])
	if err != nil {
		return fmt.Errorf("list owned servers: %w", err)
	}
	if len(owned) > 0 {
		return &OwnsServersError{Servers: owned}
	}
	return nil
}

// CheckAccountDeletable returns *OwnsServersError while userID owns a
// server, as DeleteAccount would refuse, and nil otherwise. It deletes
// nothing: apps ask before leaving the user's federated servers.
func (s *AuthStore) CheckAccountDeletable(ctx context.Context, userID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()
	return refuseIfOwnsServers(ctx, s.pool, userID)
}

// DeletedAccount is what DeleteAccount did that others must hear of.
type DeletedAccount struct {
	// LeftServers are the servers the user was a member of.
	LeftServers []string
	// EndedDevices are the devices signed out, whose access and media
	// tokens the caller must block.
	EndedDevices []string
}

// DeleteAccount deletes a local account, keeping its users row as a
// tombstone: everything that points at the user (messages, reactions, emoji
// and sounds in other people's servers, attachments, reports, audit log)
// keeps pointing at it. The row loses everything that identifies the person
// and goes by DeletedDisplayName. In one transaction, under the session lock:
//
//   - refuses with *OwnsServersError while the user owns a server, and with
//     ErrCredentialsChanged unless authKeyHash is still their password (or
//     the account is already deleted);
//   - leaves every server, as RemoveMember does, and drops their key
//     envelopes, read states, notification settings, friendships and the
//     blocks they made;
//   - deletes their personal emoji and sounds, and claims those files and
//     their avatar and banner for media cleanup, as DeleteEmoji does;
//   - ends every session and deletes their password and key bundles.
//
// 1:1 and group DMs stay, with their messages, for the other people in
// them; those with nobody left (their self-DM too) are deleted.
func (s *AuthStore) DeleteAccount(ctx context.Context, userID, authKeyHash string) (*DeletedAccount, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var out DeletedAccount
	err := withSessionLock(ctx, s.pool, userByID, userID, func(tx pgx.Tx, _ string) error {
		var current bool
		if err := tx.QueryRow(ctx,
			`SELECT EXISTS(SELECT 1 FROM user_auth a JOIN users u ON u.id = a.user_id
			                WHERE a.user_id = $1 AND a.auth_key_hash = $2 AND u.deleted_at IS NULL)`,
			userID, authKeyHash,
		).Scan(&current); err != nil {
			return fmt.Errorf("check credentials: %w", err)
		}
		if !current {
			return ErrCredentialsChanged
		}

		// A server created or handed to them meanwhile has committed by now:
		// its owner_id trigger takes the users row FOR SHARE, which waited
		// for the session lock or made it wait.
		if err := refuseIfOwnsServers(ctx, tx, userID); err != nil {
			return err
		}

		rows, err := tx.Query(ctx, `DELETE FROM members WHERE user_id = $1 RETURNING server_id`, userID)
		if err != nil {
			return fmt.Errorf("leave servers: %w", err)
		}
		if out.LeftServers, err = pgx.CollectRows(rows, pgx.RowTo[string]); err != nil {
			return fmt.Errorf("leave servers: %w", err)
		}
		for _, serverID := range out.LeftServers {
			if err := removeChannelAccess(ctx, tx, userID, serverID); err != nil {
				return err
			}
		}

		for _, q := range []string{
			// What's left is in DMs and group DMs, whose keys they no longer need.
			`DELETE FROM channel_key_envelopes WHERE user_id = $1`,
			`DELETE FROM channel_read_states WHERE user_id = $1`,
			`DELETE FROM notification_preferences WHERE user_id = $1`,
			`DELETE FROM friendships WHERE requester_id = $1 OR addressee_id = $1`,
			// Blocks others made of them are the others' to keep.
			`DELETE FROM user_blocks WHERE blocker_id = $1`,
		} {
			if _, err := tx.Exec(ctx, q, userID); err != nil {
				return fmt.Errorf("delete account data: %w", err)
			}
		}
		// Their own files: personal emoji and sounds, and every avatar and
		// banner they uploaded, not just the current ones. An avatar or
		// banner URL can name any file, so only their own uploads count.
		// Locked before their emoji and sounds are deleted, the order
		// deleteReleasingFile and DeleteServer keep.
		rows, err = tx.Query(ctx,
			`SELECT a.id FROM attachments a
			  WHERE a.id IN (SELECT attachment_id FROM server_emojis WHERE user_id = $1 AND server_id IS NULL
			                 UNION SELECT attachment_id FROM soundboard_sounds WHERE user_id = $1 AND server_id IS NULL)
			     OR (a.uploader_id = $1 AND a.upload_purpose IN ('profile_avatar', 'profile_banner'))
			  ORDER BY a.id FOR NO KEY UPDATE`,
			userID)
		if err != nil {
			return fmt.Errorf("find account files: %w", err)
		}
		files, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return fmt.Errorf("find account files: %w", err)
		}
		for _, table := range []string{"server_emojis", "soundboard_sounds"} {
			if _, err := tx.Exec(ctx, `DELETE FROM `+table+` WHERE user_id = $1 AND server_id IS NULL`, userID); err != nil {
				return fmt.Errorf("delete personal %s: %w", table, err)
			}
		}

		// The tombstone. The signing public key stays: others verify the
		// signatures on the messages they already have with it, and it
		// identifies nobody. Nobody can wrap a new key for them, as they are
		// in no server and message requests and friend requests are refused.
		if _, err := tx.Exec(ctx,
			`UPDATE users SET deleted_at = now(), updated_at = now(),
			        email = NULL, username = $2, display_name = $3,
			        avatar_url = NULL, banner_url = NULL, bio = NULL, pronouns = NULL,
			        theme_color_primary = NULL, theme_color_secondary = NULL,
			        connections = '[]', simple_mode = false, emoji_scale = 1.0,
			        audio_preferences = DEFAULT,
			        dm_privacy = 'nobody', friend_request_privacy = 'nobody', profile_privacy = 'nobody'
			  WHERE id = $1`,
			userID, DeletedUsername(userID), DeletedDisplayName,
		); err != nil {
			return fmt.Errorf("scrub user: %w", err)
		}

		// With the avatar, banner and personal emoji gone, releasable no
		// longer counts them.
		if err := releaseFiles(ctx, tx, files); err != nil {
			return fmt.Errorf("release account files: %w", err)
		}

		// DMs and group DMs nobody can read any more: their self-DM, and
		// those whose other members are all deleted too. Deleting them
		// queues their messages' purge from ScyllaDB and releases their
		// attachments, as for any deleted channel (report evidence stays).
		// Two members deleted at once each see the other as still there:
		// DeleteAbandonedDMs sweeps up after them.
		if _, err := tx.Exec(ctx,
			`DELETE FROM channels c
			  WHERE c.id IN (SELECT channel_id FROM channel_members WHERE user_id = $1)
			    AND `+abandonedDM,
			userID); err != nil {
			return fmt.Errorf("delete abandoned DMs: %w", err)
		}

		if out.EndedDevices, err = endSessions(ctx, tx, userID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM user_auth WHERE user_id = $1`, userID); err != nil {
			return fmt.Errorf("delete credentials: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("delete account: %w", err)
	}
	return &out, nil
}

// abandonedDM matches a DM or group DM (channels aliased c) with no member
// whose account is still there.
const abandonedDM = `c.type IN (3, 4)
	AND NOT EXISTS (SELECT 1 FROM channel_members cm JOIN users u ON u.id = cm.user_id
	                 WHERE cm.channel_id = c.id AND u.deleted_at IS NULL)`

// DeleteAbandonedDMs deletes the DMs and group DMs left with only deleted
// accounts in them, as DeleteAccount does for the user it deletes. It catches
// those DeleteAccount can't: each of two deletions at once sees the other's
// account as still there. Returns how many it deleted.
func (s *AuthStore) DeleteAbandonedDMs(ctx context.Context) (int64, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tag, err := s.pool.Exec(ctx,
		`DELETE FROM channels c
		  WHERE c.id IN (SELECT cm.channel_id FROM channel_members cm JOIN users u ON u.id = cm.user_id
		                  WHERE u.deleted_at IS NOT NULL)
		    AND `+abandonedDM)
	if err != nil {
		return 0, fmt.Errorf("delete abandoned DMs: %w", err)
	}
	return tag.RowsAffected(), nil
}
