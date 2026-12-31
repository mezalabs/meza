BEGIN;

-- Rollback: audit_log_actor_set_null_and_id_paging
-- Entries whose moderator was deleted can't satisfy NOT NULL again; they go,
-- as ON DELETE CASCADE would have taken them.

DROP INDEX IF EXISTS idx_audit_log_server_action_id;
DROP INDEX IF EXISTS idx_audit_log_server_actor_id;
DROP INDEX IF EXISTS idx_audit_log_server_id;
CREATE INDEX IF NOT EXISTS idx_audit_log_server_created ON audit_log (server_id, created_at DESC);

DELETE FROM audit_log WHERE actor_id IS NULL;
ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_actor_id_fkey;
ALTER TABLE audit_log ADD CONSTRAINT audit_log_actor_id_fkey
    FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE audit_log ALTER COLUMN actor_id SET NOT NULL;

COMMIT;
