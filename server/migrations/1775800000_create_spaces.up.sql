BEGIN;

-- Migration: create_spaces
-- All statements must be idempotent (use IF NOT EXISTS, IF EXISTS, ON CONFLICT, etc.)
--
-- Spaces v1: a channel-owned file index over existing encrypted attachments.
-- Postgres owns the tree and the reference state; Scylla owns messages; MinIO
-- owns bytes. Nothing here moves or rewrites an object: filing, renaming and
-- moving only change rows.
--
-- Reference lifetime. An attachment that a Space has ever captured or
-- received as a direct upload is "space tracked". A tracked attachment stays
-- alive while at least one of these exists:
--   * a space_message_refs row (the chat message that carried it), or
--   * a space_entries row (an inbox or kept file).
-- When the last one goes, a trigger stamps attachments.space_released_at and
-- media cleanup later claims the row (status 'deleting') and deletes the
-- bytes. Attachments without tracking keep today's behaviour exactly: they
-- are never collected because a message was deleted.

-- Attachment lifecycle --------------------------------------------------------

ALTER TABLE attachments DROP CONSTRAINT IF EXISTS attachments_status_check;
ALTER TABLE attachments ADD CONSTRAINT attachments_status_check
    CHECK (status IN ('pending', 'processing', 'completed', 'deleting'));

ALTER TABLE attachments ADD COLUMN IF NOT EXISTS space_tracked     BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS space_released_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_attachments_space_released
    ON attachments (space_released_at)
    WHERE space_tracked AND space_released_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_attachments_deleting
    ON attachments (updated_at)
    WHERE status = 'deleting';

-- Spaces ----------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS channel_spaces (
    channel_id         TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
    enabled            BOOLEAN NOT NULL DEFAULT true,
    -- Bumped each time the Space is (re-)enabled. Recorded on every capture
    -- reservation so a capture can be traced to the enable interval it
    -- belongs to.
    capture_generation BIGINT  NOT NULL DEFAULT 1,
    root_entry_id      TEXT    NOT NULL,
    inbox_entry_id     TEXT    NOT NULL,
    -- Monotonic; bumped by every change a client could see in the tree.
    revision           BIGINT  NOT NULL DEFAULT 1,
    file_count         INTEGER NOT NULL DEFAULT 0,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT channel_spaces_file_count_check CHECK (file_count >= 0)
);

CREATE TABLE IF NOT EXISTS space_entries (
    id                TEXT PRIMARY KEY,
    channel_id        TEXT NOT NULL REFERENCES channel_spaces(channel_id) ON DELETE CASCADE,
    parent_id         TEXT,
    kind              TEXT NOT NULL,
    name              TEXT NOT NULL,
    -- Normalized name used for sibling uniqueness (lower-cased, NFC is
    -- applied by the application before insert).
    name_key          TEXT NOT NULL,
    attachment_id     TEXT REFERENCES attachments(id) ON DELETE CASCADE,
    retention         TEXT,
    -- The chat message this file was captured from. Cleared when that
    -- message is deleted, which is what removes "Show in chat".
    source_message_id TEXT,
    creator_id        TEXT NOT NULL,
    client_op_id      TEXT,
    version           BIGINT NOT NULL DEFAULT 1,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT space_entries_channel_id_key UNIQUE (channel_id, id),
    -- A parent is always an entry in the same channel.
    CONSTRAINT space_entries_parent_fk FOREIGN KEY (channel_id, parent_id)
        REFERENCES space_entries (channel_id, id) ON DELETE CASCADE,
    CONSTRAINT space_entries_kind_check CHECK (kind IN ('root', 'inbox', 'folder', 'file')),
    CONSTRAINT space_entries_retention_check CHECK (retention IN ('inbox', 'kept')),
    CONSTRAINT space_entries_root_parent_check CHECK ((kind = 'root') = (parent_id IS NULL)),
    CONSTRAINT space_entries_file_attachment_check CHECK ((kind = 'file') = (attachment_id IS NOT NULL)),
    CONSTRAINT space_entries_file_retention_check CHECK ((kind = 'file') = (retention IS NOT NULL)),
    CONSTRAINT space_entries_name_check CHECK (char_length(name) BETWEEN 1 AND 255)
);

-- Listing: one folder at a time, folders before files, by name, stable on id.
CREATE INDEX IF NOT EXISTS idx_space_entries_listing
    ON space_entries (parent_id, (kind = 'file'), name_key, id);
-- Curated folders need distinct sibling names; the inbox allows duplicates.
CREATE UNIQUE INDEX IF NOT EXISTS idx_space_entries_sibling_name
    ON space_entries (parent_id, name_key)
    WHERE retention IS DISTINCT FROM 'inbox';
-- Source-message lookup for deletion and "Show in chat".
CREATE UNIQUE INDEX IF NOT EXISTS idx_space_entries_source
    ON space_entries (channel_id, source_message_id, attachment_id)
    WHERE source_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_space_entries_attachment
    ON space_entries (attachment_id)
    WHERE attachment_id IS NOT NULL;
-- Idempotent direct uploads.
CREATE UNIQUE INDEX IF NOT EXISTS idx_space_entries_client_op
    ON space_entries (channel_id, creator_id, client_op_id)
    WHERE client_op_id IS NOT NULL;

-- Message–attachment references ---------------------------------------------
--
-- One row per (message, attachment) captured by a Space. The state doubles as
-- the durable pending-operation record at the Postgres–Scylla boundary:
--   pending  — reserved before the Scylla insert; finalized after it.
--   live     — the message exists and carries the attachment.
--   deleting — deletion has started; the Scylla delete may not have run yet.
-- Rows stuck in pending or deleting are resumed by the chat service
-- reconciler.

CREATE TABLE IF NOT EXISTS space_message_refs (
    channel_id         TEXT NOT NULL REFERENCES channel_spaces(channel_id) ON DELETE CASCADE,
    message_id         TEXT NOT NULL,
    attachment_id      TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
    author_id          TEXT NOT NULL,
    position           SMALLINT NOT NULL DEFAULT 0,
    state              TEXT NOT NULL,
    capture_generation BIGINT NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (channel_id, message_id, attachment_id),
    CONSTRAINT space_message_refs_state_check CHECK (state IN ('pending', 'live', 'deleting'))
);

CREATE INDEX IF NOT EXISTS idx_space_message_refs_attachment
    ON space_message_refs (attachment_id);
CREATE INDEX IF NOT EXISTS idx_space_message_refs_unsettled
    ON space_message_refs (updated_at)
    WHERE state <> 'live';

-- Release bookkeeping ---------------------------------------------------------
--
-- Runs for every path that removes a reference, including cascades from
-- channel or server deletion, so cleanup can never miss a released file.

CREATE OR REPLACE FUNCTION space_release_attachment() RETURNS trigger AS $$
BEGIN
    IF OLD.attachment_id IS NULL THEN
        RETURN NULL;
    END IF;
    -- Lock the attachment first, then check for remaining references in a
    -- separate statement. Under READ COMMITTED each statement takes a fresh
    -- snapshot, so whichever of two concurrent last-reference deletions
    -- gets the lock second sees the other's commit and stamps the release.
    -- Checking inside the UPDATE alone lets both miss it and leak the file.
    PERFORM 1 FROM attachments WHERE id = OLD.attachment_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    UPDATE attachments a
       SET space_released_at = now()
     WHERE a.id = OLD.attachment_id
       AND a.space_tracked
       AND a.space_released_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM space_message_refs r WHERE r.attachment_id = a.id)
       AND NOT EXISTS (SELECT 1 FROM space_entries e WHERE e.attachment_id = a.id);
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_space_message_refs_release ON space_message_refs;
CREATE TRIGGER trg_space_message_refs_release
    AFTER DELETE ON space_message_refs
    FOR EACH ROW EXECUTE FUNCTION space_release_attachment();

DROP TRIGGER IF EXISTS trg_space_entries_release ON space_entries;
CREATE TRIGGER trg_space_entries_release
    AFTER DELETE ON space_entries
    FOR EACH ROW EXECUTE FUNCTION space_release_attachment();

COMMIT;
