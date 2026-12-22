BEGIN;

-- Migration: federated_users_without_email
-- All statements must be idempotent (use IF NOT EXISTS, IF EXISTS, ON CONFLICT, etc.)
--
-- Federated (shadow) users have no email on this instance: their account lives
-- on their home server. users.email was NOT NULL, so FederationJoin could not
-- create them at all. Make email NULL exactly for federated users, so no
-- email-based lookup (login, GetSalt, recovery) can ever match one.

ALTER TABLE users ALTER COLUMN email DROP NOT NULL;

UPDATE users SET email = NULL WHERE is_federated AND email IS NOT NULL;

ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_email_iff_local;
ALTER TABLE users ADD CONSTRAINT chk_email_iff_local CHECK (is_federated = (email IS NULL));

COMMIT;
