package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/mezalabs/meza/internal/models"
)

// MediaStore implements MediaStorer using PostgreSQL.
type MediaStore struct {
	pool *pgxpool.Pool
}

// NewMediaStore creates a new MediaStore backed by a pgxpool.Pool.
func NewMediaStore(pool *pgxpool.Pool) *MediaStore {
	return &MediaStore{pool: pool}
}

// attachmentColumns is the canonical column list for attachment queries.
const attachmentColumns = `id, uploader_id, upload_purpose, object_key, thumbnail_key, filename, content_type, original_content_type, size_bytes, width, height, status, micro_thumbnail_data, encrypted_key, is_spoiler, channel_id, created_at, updated_at, completed_at, expires_at, linked_at, space_tracked`

func scanAttachment(row interface{ Scan(dest ...any) error }, a *models.Attachment) error {
	return row.Scan(
		&a.ID, &a.UploaderID, &a.UploadPurpose, &a.ObjectKey, &a.ThumbnailKey,
		&a.Filename, &a.ContentType, &a.OriginalContentType, &a.SizeBytes, &a.Width, &a.Height,
		&a.Status, &a.MicroThumbnailData, &a.EncryptedKey, &a.IsSpoiler, &a.ChannelID, &a.CreatedAt, &a.UpdatedAt, &a.CompletedAt, &a.ExpiresAt,
		&a.LinkedAt, &a.SpaceTracked,
	)
}

func (s *MediaStore) CreateAttachment(ctx context.Context, attachment *models.Attachment) (*models.Attachment, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var a models.Attachment
	err := scanAttachment(s.pool.QueryRow(ctx,
		`INSERT INTO attachments (id, uploader_id, upload_purpose, object_key, thumbnail_key, filename, content_type, original_content_type, size_bytes, width, height, status, created_at, updated_at, completed_at, expires_at)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
		 RETURNING `+attachmentColumns,
		attachment.ID, attachment.UploaderID, attachment.UploadPurpose, attachment.ObjectKey, attachment.ThumbnailKey,
		attachment.Filename, attachment.ContentType, attachment.OriginalContentType, attachment.SizeBytes, attachment.Width, attachment.Height,
		attachment.Status, attachment.CreatedAt, attachment.UpdatedAt, attachment.CompletedAt, attachment.ExpiresAt,
	), &a)
	if err != nil {
		return nil, fmt.Errorf("insert attachment: %w", err)
	}
	return &a, nil
}

func (s *MediaStore) GetAttachment(ctx context.Context, id string) (*models.Attachment, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var a models.Attachment
	err := scanAttachment(s.pool.QueryRow(ctx,
		`SELECT `+attachmentColumns+` FROM attachments WHERE id = $1`, id,
	), &a)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("attachment not found")
		}
		return nil, fmt.Errorf("query attachment: %w", err)
	}
	return &a, nil
}

func (s *MediaStore) GetAttachmentsByIDs(ctx context.Context, attachmentIDs []string) (map[string]*models.Attachment, error) {
	if len(attachmentIDs) == 0 {
		return map[string]*models.Attachment{}, nil
	}
	if len(attachmentIDs) > 1000 {
		return nil, fmt.Errorf("too many attachment IDs: %d (max 1000)", len(attachmentIDs))
	}

	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT `+attachmentColumns+` FROM attachments WHERE id = ANY($1)`,
		attachmentIDs,
	)
	if err != nil {
		return nil, fmt.Errorf("query attachments by IDs: %w", err)
	}
	defer rows.Close()

	result := make(map[string]*models.Attachment, len(attachmentIDs))
	for rows.Next() {
		var a models.Attachment
		if err := scanAttachment(rows, &a); err != nil {
			return nil, fmt.Errorf("scan attachment: %w", err)
		}
		result[a.ID] = &a
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate attachments: %w", err)
	}
	return result, nil
}

func (s *MediaStore) CountPendingByUploader(ctx context.Context, uploaderID string) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var count int
	err := s.pool.QueryRow(ctx,
		`SELECT COUNT(*) FROM attachments WHERE uploader_id = $1 AND status = 'pending'`, uploaderID,
	).Scan(&count)
	if err != nil {
		return 0, fmt.Errorf("count pending attachments: %w", err)
	}
	return count, nil
}

func (s *MediaStore) TransitionToProcessing(ctx context.Context, id, uploaderID string) (*models.Attachment, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var a models.Attachment
	err := scanAttachment(s.pool.QueryRow(ctx,
		`UPDATE attachments SET status = 'processing', expires_at = now() + interval '1 hour', updated_at = now()
		 WHERE id = $1 AND uploader_id = $2 AND status = 'pending'
		 RETURNING `+attachmentColumns,
		id, uploaderID,
	), &a)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("transition attachment to processing: %w", err)
	}
	return &a, nil
}

func (s *MediaStore) UpdateAttachmentCompleted(ctx context.Context, id string, sizeBytes int64, contentType string, width, height int, thumbnailKey string, microThumbnailData string, encryptedKey []byte, isSpoiler bool) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	tag, err := s.pool.Exec(ctx,
		`UPDATE attachments SET status = 'completed', size_bytes = $2, content_type = $3, width = $4, height = $5, thumbnail_key = $6, micro_thumbnail_data = $7, encrypted_key = $8, is_spoiler = $9, completed_at = now(), expires_at = NULL, updated_at = now()
		 WHERE id = $1 AND status = 'processing'`,
		id, sizeBytes, contentType, width, height, thumbnailKey, microThumbnailData, encryptedKey, isSpoiler,
	)
	if err != nil {
		return fmt.Errorf("update attachment completed: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("attachment %s not in processing state", id)
	}
	return nil
}

func (s *MediaStore) DeleteAttachment(ctx context.Context, id string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx, `DELETE FROM attachments WHERE id = $1`, id)
	if err != nil {
		return fmt.Errorf("delete attachment: %w", err)
	}
	return nil
}

func (s *MediaStore) ResetAttachmentToPending(ctx context.Context, id string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx,
		`UPDATE attachments SET status = 'pending', expires_at = now() + interval '2 hours', updated_at = now()
		 WHERE id = $1 AND status = 'completed'
		   -- Never revive a file another message or a Space still holds:
		   -- linked means an earlier message owns it; tracked means a
		   -- Space entry or live reference does.
		   AND linked_at IS NULL AND NOT space_tracked`,
		id,
	)
	if err != nil {
		return fmt.Errorf("reset attachment to pending: %w", err)
	}
	return nil
}

func (s *MediaStore) LinkAttachments(ctx context.Context, ids []string, channelID string) error {
	if len(ids) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx,
		`UPDATE attachments SET linked_at = now(), channel_id = $2
		  WHERE id = ANY($1) AND status = 'completed' AND (linked_at IS NULL OR space_tracked)`,
		ids, channelID,
	)
	if err != nil {
		return fmt.Errorf("link attachments: %w", err)
	}
	return nil
}

// ReleaseMessageAttachments claims a deleted message's attachments for
// deletion: no download is allowed from then on and cleanup removes them.
// Only attachments linked to channelID are touched; Space-tracked ones are
// released through their references.
func (s *MediaStore) ReleaseMessageAttachments(ctx context.Context, channelID string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx,
		`UPDATE attachments SET status = 'deleting', updated_at = now()
		  WHERE id = ANY($1) AND channel_id = $2 AND status = 'completed' AND NOT space_tracked`,
		ids, channelID,
	)
	if err != nil {
		return fmt.Errorf("release message attachments: %w", err)
	}
	return nil
}

// ClaimUnlinkedAttachments claims completed chat uploads that were never
// linked to a message or a Space, moving them to 'deleting' so a concurrent
// send or Space attach (which require 'completed') can no longer take them.
// The caller deletes the objects, then the rows.
func (s *MediaStore) ClaimUnlinkedAttachments(ctx context.Context, olderThan time.Time, limit int) ([]*models.Attachment, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`UPDATE attachments SET status = 'deleting', updated_at = now()
		  WHERE id IN (
		        SELECT id FROM attachments a
		         WHERE status = 'completed' AND linked_at IS NULL AND upload_purpose = 'chat_attachment'
		           AND NOT space_tracked AND completed_at IS NOT NULL AND completed_at < $1
		           AND `+notReportEvidence+`
		         ORDER BY completed_at LIMIT $2
		         FOR UPDATE SKIP LOCKED)
		    AND status = 'completed' AND linked_at IS NULL AND NOT space_tracked
		 RETURNING `+attachmentColumns,
		olderThan, limit,
	)
	if err != nil {
		return nil, fmt.Errorf("claim unlinked attachments: %w", err)
	}
	return collectAttachments(rows)
}

// ClaimReleasedAttachments claims Space-tracked attachments whose last
// reference went away before releasedBefore. Candidates are locked first and
// then re-checked in a fresh statement, so a reference committed by a
// concurrent send or attach — both of which update the attachment row
// before adding a reference — is always seen and the row is skipped.
func (s *MediaStore) ClaimReleasedAttachments(ctx context.Context, releasedBefore time.Time, limit int) ([]*models.Attachment, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	var claimed []*models.Attachment
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx,
			`SELECT id FROM attachments a
			  WHERE space_tracked AND space_released_at IS NOT NULL AND space_released_at < $1
			    AND status = 'completed' AND `+notReportEvidence+`
			  ORDER BY space_released_at LIMIT $2
			  FOR UPDATE SKIP LOCKED`, releasedBefore, limit)
		if err != nil {
			return fmt.Errorf("lock released attachments: %w", err)
		}
		var ids []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			ids = append(ids, id)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if len(ids) == 0 {
			return nil
		}
		rows, err = tx.Query(ctx,
			`UPDATE attachments a SET status = 'deleting', updated_at = now()
			  WHERE a.id = ANY($1) AND a.status = 'completed' AND a.space_released_at IS NOT NULL
			    AND NOT EXISTS (SELECT 1 FROM space_message_refs r WHERE r.attachment_id = a.id)
			    AND NOT EXISTS (SELECT 1 FROM space_entries e WHERE e.attachment_id = a.id)
			 RETURNING `+attachmentColumns, ids)
		if err != nil {
			return fmt.Errorf("claim released attachments: %w", err)
		}
		claimed, err = collectAttachments(rows)
		return err
	})
	if err != nil {
		return nil, err
	}
	return claimed, nil
}

// notReportEvidence holds back files a report keeps as evidence until its
// snapshot is purged (docs/RUNBOOK_REPORTS.md). Needs the attachments row
// aliased a. Every query that picks attachments for deletion must use it.
const notReportEvidence = `NOT EXISTS (SELECT 1 FROM reports r
	WHERE r.snapshot_purged_at IS NULL AND r.snapshot_attachments @> jsonb_build_array(a.id))`

// FindStaleDeletingAttachments returns rows claimed for deletion since
// before, so cleanup deletes their objects (or retries a failed delete).
// Rows a report holds as evidence are left alone.
func (s *MediaStore) FindStaleDeletingAttachments(ctx context.Context, before time.Time, limit int) ([]*models.Attachment, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`UPDATE attachments SET updated_at = now()
		  WHERE id IN (SELECT id FROM attachments a WHERE status = 'deleting' AND updated_at < $1
		                AND `+notReportEvidence+`
		                ORDER BY updated_at LIMIT $2 FOR UPDATE SKIP LOCKED)
		 RETURNING `+attachmentColumns, before, limit)
	if err != nil {
		return nil, fmt.Errorf("find stale deleting attachments: %w", err)
	}
	return collectAttachments(rows)
}

// DeleteClaimedAttachment removes a row cleanup claimed, once its objects
// are gone. It never deletes a row that is not in 'deleting'.
func (s *MediaStore) DeleteClaimedAttachment(ctx context.Context, id string) error {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	_, err := s.pool.Exec(ctx, `DELETE FROM attachments WHERE id = $1 AND status = 'deleting'`, id)
	if err != nil {
		return fmt.Errorf("delete claimed attachment: %w", err)
	}
	return nil
}

func collectAttachments(rows pgx.Rows) ([]*models.Attachment, error) {
	defer rows.Close()
	var attachments []*models.Attachment
	for rows.Next() {
		var a models.Attachment
		if err := scanAttachment(rows, &a); err != nil {
			return nil, fmt.Errorf("scan attachment: %w", err)
		}
		attachments = append(attachments, &a)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate attachments: %w", err)
	}
	return attachments, nil
}

func (s *MediaStore) FindOrphanedUploads(ctx context.Context, before time.Time, limit int) ([]*models.Attachment, error) {
	ctx, cancel := context.WithTimeout(ctx, defaultQueryTimeout)
	defer cancel()

	rows, err := s.pool.Query(ctx,
		`SELECT `+attachmentColumns+`
		 FROM attachments
		 WHERE status IN ('pending', 'processing') AND expires_at IS NOT NULL AND expires_at < $1
		 ORDER BY created_at LIMIT $2`,
		before, limit,
	)
	if err != nil {
		return nil, fmt.Errorf("query orphaned uploads: %w", err)
	}
	defer rows.Close()

	var attachments []*models.Attachment
	for rows.Next() {
		var a models.Attachment
		if err := scanAttachment(rows, &a); err != nil {
			return nil, fmt.Errorf("scan orphaned upload: %w", err)
		}
		attachments = append(attachments, &a)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate orphaned uploads: %w", err)
	}
	return attachments, nil
}
