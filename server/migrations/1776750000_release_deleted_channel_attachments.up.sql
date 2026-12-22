BEGIN;

-- Migration: release_deleted_channel_attachments
-- All statements must be idempotent (use IF NOT EXISTS, IF EXISTS, ON CONFLICT, etc.)
--
-- Deleting a channel used to set its attachments' channel_id to NULL, which
-- left them downloadable by anyone sharing a server with the uploader and
-- kept the files forever. Now a deleted channel's attachments are claimed
-- for deletion ('deleting'): no download is allowed from then on, and media
-- cleanup removes the files and rows. This covers every way a channel goes,
-- including a server deletion's cascade. Space-tracked attachments are
-- released through their references, as before.

CREATE OR REPLACE FUNCTION release_channel_attachments() RETURNS trigger AS $$
BEGIN
    UPDATE attachments SET status = 'deleting', updated_at = now()
     WHERE channel_id = OLD.id AND status = 'completed' AND NOT space_tracked;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_channels_release_attachments ON channels;
CREATE TRIGGER trg_channels_release_attachments
    AFTER DELETE ON channels
    FOR EACH ROW EXECUTE FUNCTION release_channel_attachments();

-- Attachments already left behind: linked to a channel that no longer
-- exists, or detached from one (channel_id NULL). Every send has set
-- channel_id since it was added, before the March 2026 reset that
-- invalidated all earlier encrypted data, so a linked attachment without a
-- channel can only come from a deleted channel.
UPDATE attachments a SET status = 'deleting', updated_at = now()
 WHERE a.status = 'completed' AND NOT a.space_tracked
   AND a.upload_purpose = 'chat_attachment' AND a.linked_at IS NOT NULL
   AND (a.channel_id IS NULL
        OR NOT EXISTS (SELECT 1 FROM channels c WHERE c.id = a.channel_id));

-- Speeds up cleanup's check that keeps attachments still listed as report
-- evidence (snapshot_purged_at IS NULL).
CREATE INDEX IF NOT EXISTS idx_reports_snapshot_attachments
    ON reports USING gin (snapshot_attachments jsonb_path_ops)
    WHERE snapshot_purged_at IS NULL;

COMMIT;
