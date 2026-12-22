BEGIN;

-- Migration: devices_push_address_index
-- All statements must be idempotent (use IF NOT EXISTS, IF EXISTS, ON CONFLICT, etc.)
--
-- Registering a push token or web-push endpoint takes it off every other
-- device row holding it (one install, one account). These indexes keep that
-- equality lookup from scanning the whole devices table. Hash indexes, as
-- only equality is needed and a btree entry can't exceed ~2.7 kB, which a
-- web-push endpoint stored before RegisterDevice capped its length could.
-- Not unique: existing rows may share an address until they are next
-- registered or pruned.

CREATE INDEX IF NOT EXISTS idx_devices_push_token ON devices USING hash (push_token) WHERE push_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_devices_push_endpoint ON devices USING hash (push_endpoint) WHERE push_endpoint IS NOT NULL;

COMMIT;
