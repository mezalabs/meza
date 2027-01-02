BEGIN;

-- Rollback: servers_owner_restrict

ALTER TABLE servers DROP CONSTRAINT IF EXISTS servers_owner_id_fkey;
ALTER TABLE servers ADD CONSTRAINT servers_owner_id_fkey
    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE;

COMMIT;
