BEGIN;

-- Rollback: channel_message_purges

DROP INDEX IF EXISTS idx_reports_held_messages;
DROP INDEX IF EXISTS idx_reports_target_channel;
DROP TRIGGER IF EXISTS trg_channels_queue_message_purge ON channels;
DROP FUNCTION IF EXISTS queue_channel_message_purge();
DROP TABLE IF EXISTS channel_message_purges;

COMMIT;
