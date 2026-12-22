BEGIN;

-- Rollback: federated_users_without_email
--
-- Gives federated users an undeliverable placeholder so email can be NOT NULL
-- again.

ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_email_iff_local;

UPDATE users SET email = 'federated+' || id || '@invalid' WHERE email IS NULL;

ALTER TABLE users ALTER COLUMN email SET NOT NULL;

COMMIT;
