BEGIN;

-- Migration: servers_owner_restrict
-- All statements must be idempotent (use IF NOT EXISTS, IF EXISTS, ON CONFLICT, etc.)
--
-- Deleting a user who still owns a server is refused, instead of cascading
-- the server away without anything DeleteServer does. See docs/SERVER.md.

ALTER TABLE servers DROP CONSTRAINT IF EXISTS servers_owner_id_fkey;
ALTER TABLE servers ADD CONSTRAINT servers_owner_id_fkey
    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE RESTRICT;

COMMIT;
