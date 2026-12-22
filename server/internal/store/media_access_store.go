package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/models"
)

// MediaAccessStore implements MediaAccessChecker using the Postgres pool.
// It verifies download access based on the attachment's upload_purpose:
//
//   - chat_attachment (linked):   user must have channel access (HasChannelAccess)
//   - chat_attachment (unlinked): only the uploader may access
//   - server_emoji:               any authenticated user (used across servers)
//   - soundboard:                 user must be a server member (or owner for personal)
//   - profile_avatar, profile_banner, server_icon, server_banner:
//     public to any authenticated user (avatars appear in message
//     lists; icons appear on invite pages)
//
// Every check runs against the database: losing access to a channel applies
// to the next request. Presigned URLs already issued stay valid until they
// expire.
type MediaAccessStore struct {
	pool    *pgxpool.Pool
	permChk *ChannelPermissionStore
}

// NewMediaAccessStore creates a MediaAccessStore.
// permChk is used for channel access checks on chat attachments.
func NewMediaAccessStore(pool *pgxpool.Pool, permChk *ChannelPermissionStore) *MediaAccessStore {
	return &MediaAccessStore{pool: pool, permChk: permChk}
}

func (s *MediaAccessStore) CheckAttachmentAccess(ctx context.Context, attachment *models.Attachment, userID string) error {
	if attachment.Status == models.AttachmentStatusDeleting {
		return ErrNotFound
	}
	// Space-tracked attachments are authorized only through a live
	// reference, never through channel_id.
	if attachment.SpaceTracked {
		return s.checkSpaceTrackedAccess(ctx, attachment, userID)
	}
	if IsPublicPurpose(attachment.UploadPurpose) {
		return nil
	}
	switch attachment.UploadPurpose {
	case "chat_attachment":
		return s.checkChatAttachmentAccess(ctx, attachment, userID)
	case "soundboard":
		return s.checkSoundboardAccess(ctx, attachment, userID)
	default:
		// Unknown purpose — fail closed.
		return ErrNotFound
	}
}

// IsPublicPurpose reports whether uploads of this purpose may be fetched by
// any signed-in user: avatars and icons appear in message lists and on
// invite pages, and custom emoji can be used across servers, so limiting
// them to their server's members would break images for other viewers.
func IsPublicPurpose(purpose string) bool {
	switch purpose {
	case "profile_avatar", "profile_banner", "server_icon", "server_banner", "server_emoji":
		return true
	}
	return false
}

// checkChatAttachmentAccess verifies channel-level access for a chat attachment.
// If the attachment is linked to a channel, the user must have channel access:
// for a private channel that means membership, not just ViewChannel.
// If not yet linked (pending upload), only the uploader may access it.
func (s *MediaAccessStore) checkChatAttachmentAccess(ctx context.Context, attachment *models.Attachment, userID string) error {
	if attachment.ChannelID == nil || *attachment.ChannelID == "" {
		// Not sent yet: only the uploader may fetch it.
		if attachment.UploaderID == userID {
			return nil
		}
		return ErrNotFound
	}

	allowed, err := s.permChk.HasChannelAccess(ctx, userID, *attachment.ChannelID)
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
