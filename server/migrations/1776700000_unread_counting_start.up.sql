BEGIN;

-- Migration: unread_counting_start
-- All statements must be idempotent (use IF NOT EXISTS, IF EXISTS, ON CONFLICT, etc.)
--
-- When this server began to report unread messages in channels a user has
-- never opened: when this migration ran. Older messages in such channels don't
-- count, or every old channel would turn unread at once for everybody.
--
-- A new table with one row: no existing table is locked or changed.

CREATE TABLE IF NOT EXISTS unread_counting_start (
    only_row   BOOLEAN PRIMARY KEY DEFAULT true CHECK (only_row),
    started_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO unread_counting_start DEFAULT VALUES ON CONFLICT DO NOTHING;

COMMIT;
