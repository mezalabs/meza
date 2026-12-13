package store

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/models"
)

// MediaAccessStore implements MediaAccessChecker using the Postgres pool.
// It verifies download access based on the attachment's upload_purpose:
//
//   - chat_attachment (linked):   user must have channel access (HasChannelAccess)
//   - chat_attachment (unlinked): only the uploader may access
//   - server_emoji:               user must be a server member (or owner for personal)
//   - soundboard:                 user must be a server member (or owner for personal)
//   - profile_avatar, profile_banner, server_icon, server_banner:
//     public to any authenticated user (avatars appear in message
//     lists; icons appear on invite pages)
type permCacheEntry struct {
	allowed bool
	expires time.Time
}

const permCacheTTL = 5 * time.Minute

type MediaAccessStore struct {
	pool      *pgxpool.Pool
	permChk   *ChannelPermissionStore
	permCache sync.Map // key: "userID:channelID" -> permCacheEntry
}

// NewMediaAccessStore creates a MediaAccessStore.
// permChk is used for channel access checks on chat attachments.
func NewMediaAccessStore(pool *pgxpool.Pool, permChk *ChannelPermissionStore) *MediaAccessStore {
	return &MediaAccessStore{pool: pool, permChk: permChk}
}

// cachedHasChannelAccess wraps HasChannelAccess with a short-lived in-memory
// cache to avoid repeated multi-query permission resolution for the same
// user+channel.
func (s *MediaAccessStore) cachedHasChannelAccess(ctx context.Context, userID, channelID string) (bool, error) {
	key := userID + ":" + channelID
	if v, ok := s.permCache.Load(key); ok {
		entry := v.(permCacheEntry)
		if time.Now().Before(entry.expires) {
			return entry.allowed, nil
		}
		s.permCache.Delete(key)
	}

	allowed, err := s.permChk.HasChannelAccess(ctx, userID, channelID)
	if err != nil {
		return false, err
	}

	s.permCache.Store(key, permCacheEntry{
		allowed: allowed,
		expires: time.Now().Add(permCacheTTL),
	})
	return allowed, nil
}

func (s *MediaAccessStore) CheckAttachmentAccess(ctx context.Context, attachment *models.Attachment, userID string) error {
	if attachment.Status == models.AttachmentStatusDeleting {
		return ErrNotFound
	}
	// Space-tracked attachments are authorized only through a live
	// reference, never through channel_id or the legacy fallback below.
	if attachment.SpaceTracked {
		return s.checkSpaceTrackedAccess(ctx, attachment, userID)
	}
	switch attachment.UploadPurpose {
	case "chat_attachment":
		return s.checkChatAttachmentAccess(ctx, attachment, userID)
	case "server_emoji":
		// Emoji images are accessible to any authenticated user. Custom emojis
		// can appear in reactions and messages across servers, so restricting
		// downloads to the emoji's origin server would cause broken images for
		// viewers who aren't members of that server.
		return nil
	case "soundboard":
		return s.checkSoundboardAccess(ctx, attachment, userID)
	case "profile_avatar", "profile_banner", "server_icon", "server_banner":
		// Public to any authenticated user — avatars appear in message
		// lists; icons/banners appear on invite pages.
		return nil
	default:
		// Unknown purpose — fail closed.
		return ErrNotFound
	}
}

// checkChatAttachmentAccess verifies channel-level access for a chat attachment.
// If the attachment is linked to a channel, the user must have channel access:
// for a private channel that means membership, not just ViewChannel.
// If not yet linked (pending upload), only the uploader may access it.
func (s *MediaAccessStore) checkChatAttachmentAccess(ctx context.Context, attachment *models.Attachment, userID string) error {
	if attachment.ChannelID == nil || *attachment.ChannelID == "" {
		// Uploader can always access their own attachments.
		if attachment.UploaderID == userID {
			return nil
		}
		// Pre-migration attachments: linked before channel_id column existed.
		// These have linked_at set but channel_id NULL. Require shared server
		// membership as a defense-in-depth check (E2EE is the primary control).
		if attachment.LinkedAt != nil {
			slog.Warn("pre-migration attachment access (no channel_id)", "attachment", attachment.ID, "uploader", attachment.UploaderID, "requester", userID)
			return s.checkSharedServerMembership(ctx, attachment.UploaderID, userID)
		}
		return ErrNotFound
	}

	allowed, err := s.cachedHasChannelAccess(ctx, userID, *attachment.ChannelID)
	if err != nil {
		return fmt.Errorf("check channel access: %w", err)
	}
	if !allowed {
		return ErrNotFound
	}
	return nil
}

// checkSpaceTrackedAccess authorizes a download of a Space-tracked
// attachment. It is allowed when the attachment is live in a channel the
// user can read history in right now:
//
//   - a live message reference (the chat message still carries it), or
//   - a Space entry, while that channel's Space is enabled — a disabled
//     Space cannot authorize new downloads.
//
// While a send is still being finalized only its author may fetch it, and
// still only with read access to the channel. The permission check is uncached so revocation applies to the next request;
// presigned URLs already issued stay valid until they expire.
func (s *MediaAccessStore) checkSpaceTrackedAccess(ctx context.Context, attachment *models.Attachment, userID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT r.channel_id, r.state = 'pending' AND r.author_id = $2
		   FROM space_message_refs r
		  WHERE r.attachment_id = $1 AND (r.state = 'live' OR (r.state = 'pending' AND r.author_id = $2))
		 UNION
		 SELECT e.channel_id, false
		   FROM space_entries e JOIN channel_spaces cs ON cs.channel_id = e.channel_id
		  WHERE e.attachment_id = $1 AND cs.enabled`,
		attachment.ID, userID)
	if err != nil {
		return fmt.Errorf("lookup space references: %w", err)
	}
	type ref struct {
		channelID    string
		pendingOwner bool
	}
	var refs []ref
	for rows.Next() {
		var r ref
		if err := rows.Scan(&r.channelID, &r.pendingOwner); err != nil {
			rows.Close()
			return fmt.Errorf("scan space reference: %w", err)
		}
		refs = append(refs, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return fmt.Errorf("iterate space references: %w", err)
	}

	checked := map[string]bool{}
	for _, r := range refs {
		if _, done := checked[r.channelID]; done {
			continue
		}
		ok, err := s.permChk.CanReadChannelHistory(ctx, userID, r.channelID)
		if err != nil {
			return fmt.Errorf("check channel access: %w", err)
		}
		if ok {
			return nil
		}
		checked[r.channelID] = false
	}
	return ErrNotFound
}

// checkEmojiAccess verifies the user can access a server emoji's attachment.
// Personal emojis (no server) are accessible to the owner.
// Server emojis require server membership.
func (s *MediaAccessStore) checkEmojiAccess(ctx context.Context, attachment *models.Attachment, userID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var serverID *string
	var emojiUserID string
	err := s.pool.QueryRow(ctx,
		`SELECT server_id, user_id FROM server_emojis WHERE attachment_id = $1`,
		attachment.ID,
	).Scan(&serverID, &emojiUserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			// Emoji not found — orphaned attachment, allow uploader only.
			if attachment.UploaderID == userID {
				return nil
			}
			return ErrNotFound
		}
		return fmt.Errorf("lookup emoji: %w", err)
	}

	// Personal emoji: owner only.
	if serverID == nil || *serverID == "" {
		if emojiUserID == userID {
			return nil
		}
		return ErrNotFound
	}

	return s.checkServerMembership(ctx, *serverID, userID)
}

// checkSoundboardAccess verifies the user can access a soundboard sound's attachment.
func (s *MediaAccessStore) checkSoundboardAccess(ctx context.Context, attachment *models.Attachment, userID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var serverID *string
	var soundUserID string
	err := s.pool.QueryRow(ctx,
		`SELECT server_id, user_id FROM soundboard_sounds WHERE attachment_id = $1`,
		attachment.ID,
	).Scan(&serverID, &soundUserID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			if attachment.UploaderID == userID {
				return nil
			}
			return ErrNotFound
		}
		return fmt.Errorf("lookup soundboard sound: %w", err)
	}

	// Personal sound: owner only.
	if serverID == nil || *serverID == "" {
		if soundUserID == userID {
			return nil
		}
		return ErrNotFound
	}

	return s.checkServerMembership(ctx, *serverID, userID)
}

// checkSharedServerMembership returns nil if both users share at least one server.
func (s *MediaAccessStore) checkSharedServerMembership(ctx context.Context, uploaderID, userID string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var exists bool
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS(
			SELECT 1 FROM members m1
			JOIN members m2 ON m1.server_id = m2.server_id
			WHERE m1.user_id = $1 AND m2.user_id = $2
		)`,
		uploaderID, userID,
	).Scan(&exists)
	if err != nil {
		return fmt.Errorf("check shared server membership: %w", err)
	}
	if !exists {
		return ErrNotFound
	}
	return nil
}

// checkServerMembership returns nil if the user is a member, ErrNotFound otherwise.
func (s *MediaAccessStore) checkServerMembership(ctx context.Context, serverID, userID string) error {
	var exists bool
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM members WHERE server_id = $1 AND user_id = $2)`,
		serverID, userID,
	).Scan(&exists)
	if err != nil {
		return fmt.Errorf("check server membership: %w", err)
	}
	if !exists {
		return ErrNotFound
	}
	return nil
}
