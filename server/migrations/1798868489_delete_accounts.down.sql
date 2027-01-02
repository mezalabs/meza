BEGIN;

-- Rollback: delete_accounts
-- Deleted accounts stay deleted: their rows keep no email, password or
-- sessions. Only the column marking them goes, so they read as ordinary
-- accounts nobody can sign in to.

DROP TRIGGER IF EXISTS trg_channel_members_user_not_deleted ON channel_members;
DROP TRIGGER IF EXISTS trg_members_user_not_deleted ON members;
DROP TRIGGER IF EXISTS trg_servers_owner_not_deleted ON servers;
DROP FUNCTION IF EXISTS refuse_deleted_user();

ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_email_iff_local;
-- Deleted local accounts have no email; give them a placeholder that can't
-- be signed in with, so the original constraint holds.
UPDATE users SET email = 'deleted+' || id || '@invalid'
 WHERE deleted_at IS NOT NULL AND NOT is_federated AND email IS NULL;
ALTER TABLE users ADD CONSTRAINT chk_email_iff_local CHECK (is_federated = (email IS NULL));

ALTER TABLE users DROP COLUMN IF EXISTS deleted_at;

COMMIT;
