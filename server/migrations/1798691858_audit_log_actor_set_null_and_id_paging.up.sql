BEGIN;

-- Migration: audit_log_actor_set_null_and_id_paging
-- All statements must be idempotent (use IF NOT EXISTS, IF EXISTS, ON CONFLICT, etc.)
--
-- A moderator's history outlives their account: deleting a users row now
-- leaves their audit log entries with no actor instead of erasing them.
--
-- ListAuditLog pages by entry ID (a ULID, so time-ordered), optionally for
-- one action or one moderator. Retention deletes by ID too (the primary key),
-- comparing with the first ULID of the cutoff time. Nothing wrote to
-- audit_log before this, so the table is empty and the indexes build at once.

ALTER TABLE audit_log ALTER COLUMN actor_id DROP NOT NULL;
ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_actor_id_fkey;
ALTER TABLE audit_log ADD CONSTRAINT audit_log_actor_id_fkey
    FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL;

DROP INDEX IF EXISTS idx_audit_log_server_created;
CREATE INDEX IF NOT EXISTS idx_audit_log_server_id ON audit_log (server_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_log_server_actor_id ON audit_log (server_id, actor_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_log_server_action_id ON audit_log (server_id, action, id DESC);

COMMIT;
