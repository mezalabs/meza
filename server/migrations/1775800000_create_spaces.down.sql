BEGIN;

-- Rollback: create_spaces
-- Spaces rollback in production is "stop enables and capture, hide the UI";
-- this file exists for development databases only. Running it releases the
-- references that keep filed files alive, so do not run it where kept files
-- matter.

DROP TRIGGER IF EXISTS trg_space_entries_release ON space_entries;
DROP TRIGGER IF EXISTS trg_space_message_refs_release ON space_message_refs;
DROP FUNCTION IF EXISTS space_release_attachment();

DROP TABLE IF EXISTS space_message_refs;
DROP TABLE IF EXISTS space_entries;
DROP TABLE IF EXISTS channel_spaces;

DROP INDEX IF EXISTS idx_attachments_deleting;
DROP INDEX IF EXISTS idx_attachments_space_released;
ALTER TABLE attachments DROP COLUMN IF EXISTS space_released_at;
ALTER TABLE attachments DROP COLUMN IF EXISTS space_tracked;

-- Rows mid-deletion would violate the old constraint; they are garbage anyway.
DELETE FROM attachments WHERE status = 'deleting';
ALTER TABLE attachments DROP CONSTRAINT IF EXISTS attachments_status_check;
ALTER TABLE attachments ADD CONSTRAINT attachments_status_check
    CHECK (status IN ('pending', 'processing', 'completed'));

COMMIT;
