BEGIN;

-- Rollback: release_deleted_channel_attachments
-- Attachments already claimed for deletion stay claimed.

DROP INDEX IF EXISTS idx_reports_snapshot_attachments;
DROP TRIGGER IF EXISTS trg_channels_release_attachments ON channels;
DROP FUNCTION IF EXISTS release_channel_attachments();

COMMIT;
