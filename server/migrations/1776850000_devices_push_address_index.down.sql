BEGIN;

-- Rollback: devices_push_address_index

DROP INDEX IF EXISTS idx_devices_push_endpoint;
DROP INDEX IF EXISTS idx_devices_push_token;

COMMIT;
