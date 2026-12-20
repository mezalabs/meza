BEGIN;

-- Rollback: voice_text_access
-- Text chats keep the access they have now, but stop following their voice
-- channel. The rows this migration corrected are left corrected.

DROP TRIGGER IF EXISTS trg_voice_text_access ON channel_members;
DROP TRIGGER IF EXISTS trg_voice_text_access ON permission_overrides;
DROP TRIGGER IF EXISTS trg_voice_text_access_update ON channels;
DROP TRIGGER IF EXISTS trg_voice_text_access_insert ON channels;
DROP FUNCTION IF EXISTS voice_text_access_changed();
DROP FUNCTION IF EXISTS sync_voice_text_channel(TEXT, TEXT);
DROP FUNCTION IF EXISTS sync_voice_text_members(TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS sync_voice_text_overrides(TEXT, TEXT);

COMMIT;
