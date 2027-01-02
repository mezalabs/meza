BEGIN;

-- Migration: delete_accounts
-- All statements must be idempotent (use IF NOT EXISTS, IF EXISTS, ON CONFLICT, etc.)
--
-- Account deletion (DeleteAccount) keeps the users row as a tombstone, so
-- nothing that points at the user cascades. See docs/SERVER.md (Account
-- Deletion).

ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- A deleted account has no email, local or federated.
ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_email_iff_local;
ALTER TABLE users ADD CONSTRAINT chk_email_iff_local CHECK (
    CASE WHEN deleted_at IS NULL THEN is_federated = (email IS NULL)
         ELSE email IS NULL END);

-- A deleted account can't own a server, or join one or a conversation.
-- DeleteAccount refuses while the user owns a server and removes their
-- memberships, under a lock on their row; this catches what races it (a
-- CreateServer, JoinServer or group DM add already past the auth check,
-- a transfer to them). FOR SHARE waits for that lock and then reads the
-- committed row.
CREATE OR REPLACE FUNCTION refuse_deleted_user() RETURNS trigger AS $$
DECLARE
    uid  TEXT := to_jsonb(NEW) ->> TG_ARGV[0];
    gone TIMESTAMPTZ;
BEGIN
    SELECT deleted_at INTO gone FROM users WHERE id = uid FOR SHARE;
    IF gone IS NOT NULL THEN
        RAISE EXCEPTION 'user % is deleted', uid
            USING ERRCODE = 'foreign_key_violation', CONSTRAINT = 'users_not_deleted';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_servers_owner_not_deleted ON servers;
CREATE TRIGGER trg_servers_owner_not_deleted
    BEFORE INSERT OR UPDATE OF owner_id ON servers
    FOR EACH ROW EXECUTE FUNCTION refuse_deleted_user('owner_id');

DROP TRIGGER IF EXISTS trg_members_user_not_deleted ON members;
CREATE TRIGGER trg_members_user_not_deleted
    BEFORE INSERT ON members
    FOR EACH ROW EXECUTE FUNCTION refuse_deleted_user('user_id');

DROP TRIGGER IF EXISTS trg_channel_members_user_not_deleted ON channel_members;
CREATE TRIGGER trg_channel_members_user_not_deleted
    BEFORE INSERT ON channel_members
    FOR EACH ROW EXECUTE FUNCTION refuse_deleted_user('user_id');

COMMIT;
