BEGIN;

-- Migration: channel_message_purges
-- All statements must be idempotent (use IF NOT EXISTS, IF EXISTS, ON CONFLICT, etc.)
--
-- A deleted channel's messages live in ScyllaDB (messages, partitioned by
-- channel_id, and message_replies, by (channel_id, reply_to_id)), where no
-- foreign key reaches them. Deleting a channel, directly or in its server's
-- cascade, now queues it here, and the chat service's purge job deletes its
-- Scylla partitions and its link previews an hour later
-- (internal/channelpurge).
--
-- Messages a report holds as evidence are kept, as their attachments are
-- (docs/RUNBOOK_REPORTS.md): an E2EE message's report snapshot is only
-- "[encrypted message]", so the Scylla row is the evidence. The trigger runs
-- BEFORE the delete because reports.target_channel_id is ON DELETE SET NULL:
-- afterwards nothing in Postgres says which reported messages were in the
-- channel. The job re-checks each of them, and any message it reads, against
-- reports at deletion time, and keeps those still held until every report
-- listing them has snapshot_purged_at set.
--
-- due_at is when the job next takes the channel up: at first an hour after
-- the delete, so that a send or a link preview still in flight has landed
-- before the job reads the channel. Taking a channel up moves due_at past a
-- lease, which keeps other chat replicas off it and, if this one dies or
-- fails, is when it is retried. scan_cursor is the last message the job has
-- read (it reads newest first), so a retry resumes there.
-- deleted_at is for operators reading the table; the job doesn't use it.

CREATE TABLE IF NOT EXISTS channel_message_purges (
    channel_id        TEXT PRIMARY KEY,
    deleted_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    due_at            TIMESTAMPTZ NOT NULL,
    held_message_ids  TEXT[] NOT NULL DEFAULT '{}',
    scan_cursor       TEXT NOT NULL DEFAULT '',
    replies_done      BOOLEAN NOT NULL DEFAULT false,
    messages_done     BOOLEAN NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS idx_channel_message_purges_due
    ON channel_message_purges (due_at);

CREATE OR REPLACE FUNCTION queue_channel_message_purge() RETURNS trigger AS $$
BEGIN
    INSERT INTO channel_message_purges (channel_id, due_at, held_message_ids)
    SELECT OLD.id, now() + interval '1 hour',
           COALESCE(array_agg(DISTINCT r.target_message_id), '{}')
      FROM reports r
     WHERE r.target_channel_id = OLD.id
       AND r.target_message_id IS NOT NULL
       AND r.snapshot_purged_at IS NULL
    -- Queued already: it was restored (the job parks a queued channel that
    -- exists) and is deleted again. Start over, an hour from now, keeping
    -- every message held then or now.
    ON CONFLICT (channel_id) DO UPDATE SET
        deleted_at       = now(),
        due_at           = EXCLUDED.due_at,
        held_message_ids = ARRAY(SELECT DISTINCT unnest(channel_message_purges.held_message_ids
                                                        || EXCLUDED.held_message_ids)),
        scan_cursor      = '',
        replies_done     = false,
        messages_done    = false;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_channels_queue_message_purge ON channels;
CREATE TRIGGER trg_channels_queue_message_purge
    BEFORE DELETE ON channels
    FOR EACH ROW EXECUTE FUNCTION queue_channel_message_purge();

-- The trigger's lookup of a deleted channel's reports, which the
-- reports.target_channel_id foreign key's SET NULL also makes.
CREATE INDEX IF NOT EXISTS idx_reports_target_channel
    ON reports (target_channel_id)
    WHERE target_channel_id IS NOT NULL;

-- The job's check that a message is still report evidence.
CREATE INDEX IF NOT EXISTS idx_reports_held_messages
    ON reports (target_message_id)
    WHERE target_message_id IS NOT NULL AND snapshot_purged_at IS NULL;

COMMIT;
