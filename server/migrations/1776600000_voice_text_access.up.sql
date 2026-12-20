BEGIN;

-- Migration: voice_text_access
-- All statements must be idempotent (use IF NOT EXISTS, IF EXISTS, ON CONFLICT, etc.)
--
-- A voice channel's text chat is a channel of its own (its "companion",
-- channels.voice_text_channel_id), and whoever may see one may see the other.
-- Everything that decides access reads the companion's own rows, so they are
-- kept equal to the voice channel's here, in the transaction that changes
-- them: privacy, category and sync flag, permission overrides, and channel
-- members. If that fails, so does the change.
--
-- The voice channel always wins. A write to the companion alone is undone.
--
-- Each statement below only touches rows that differ within its own snapshot,
-- and every change to a voice channel commits together with its copy, so
-- concurrent changes to other rows of the same channel don't interfere.

CREATE OR REPLACE FUNCTION sync_voice_text_overrides(voice_id TEXT, text_id TEXT) RETURNS void AS $$
BEGIN
    DELETE FROM permission_overrides t
     WHERE t.channel_id = text_id
       AND NOT EXISTS (
           SELECT 1 FROM permission_overrides v
            WHERE v.channel_id = voice_id
              AND v.role_id IS NOT DISTINCT FROM t.role_id
              AND v.user_id IS NOT DISTINCT FROM t.user_id
              AND v.allow = t.allow AND v.deny = t.deny);
    INSERT INTO permission_overrides (id, channel_id, role_id, user_id, allow, deny)
    SELECT gen_random_uuid(), text_id, v.role_id, v.user_id, v.allow, v.deny
      FROM permission_overrides v
     WHERE v.channel_id = voice_id
       AND NOT EXISTS (
           SELECT 1 FROM permission_overrides t
            WHERE t.channel_id = text_id
              AND t.role_id IS NOT DISTINCT FROM v.role_id
              AND t.user_id IS NOT DISTINCT FROM v.user_id);
END;
$$ LANGUAGE plpgsql;

-- Only one member's row when for_user is given.
CREATE OR REPLACE FUNCTION sync_voice_text_members(voice_id TEXT, text_id TEXT, for_user TEXT) RETURNS void AS $$
BEGIN
    DELETE FROM channel_members t
     WHERE t.channel_id = text_id
       AND (for_user IS NULL OR t.user_id = for_user)
       AND NOT EXISTS (
           SELECT 1 FROM channel_members v
            WHERE v.channel_id = voice_id AND v.user_id = t.user_id);
    INSERT INTO channel_members (channel_id, user_id, added_at)
    SELECT text_id, v.user_id, v.added_at
      FROM channel_members v
     WHERE v.channel_id = voice_id
       AND (for_user IS NULL OR v.user_id = for_user)
       AND NOT EXISTS (
           SELECT 1 FROM channel_members t
            WHERE t.channel_id = text_id AND t.user_id = v.user_id);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION sync_voice_text_channel(voice_id TEXT, text_id TEXT) RETURNS void AS $$
BEGIN
    UPDATE channels t
       SET is_private = v.is_private,
           channel_group_id = v.channel_group_id,
           permissions_synced = v.permissions_synced,
           updated_at = now()
      FROM channels v
     WHERE v.id = voice_id AND t.id = text_id
       AND (t.is_private, t.channel_group_id, t.permissions_synced)
           IS DISTINCT FROM (v.is_private, v.channel_group_id, v.permissions_synced);
    PERFORM sync_voice_text_overrides(voice_id, text_id);
    PERFORM sync_voice_text_members(voice_id, text_id, NULL);
END;
$$ LANGUAGE plpgsql;

-- One trigger function for all three tables. The changed row may belong to the
-- voice channel or to its companion; for any other channel there is no pair
-- and nothing happens. Nor while either of them is being deleted: the join
-- needs both rows.
CREATE OR REPLACE FUNCTION voice_text_access_changed() RETURNS trigger AS $$
DECLARE
    changed TEXT;
    pair    RECORD;
BEGIN
    IF TG_TABLE_NAME = 'channels' THEN
        changed := NEW.id;
    ELSIF TG_OP = 'DELETE' THEN
        changed := OLD.channel_id;
    ELSE
        changed := NEW.channel_id;
    END IF;
    IF changed IS NULL THEN -- an override on a category
        RETURN NULL;
    END IF;

    FOR pair IN
        SELECT v.id AS voice_id, t.id AS text_id
          FROM channels v
          JOIN channels t ON t.id = v.voice_text_channel_id
         WHERE v.id = changed OR v.voice_text_channel_id = changed
    LOOP
        IF TG_TABLE_NAME = 'channels' THEN
            PERFORM sync_voice_text_channel(pair.voice_id, pair.text_id);
        ELSIF TG_TABLE_NAME = 'permission_overrides' THEN
            PERFORM sync_voice_text_overrides(pair.voice_id, pair.text_id);
        ELSIF TG_OP = 'DELETE' THEN
            PERFORM sync_voice_text_members(pair.voice_id, pair.text_id, OLD.user_id);
        ELSE
            PERFORM sync_voice_text_members(pair.voice_id, pair.text_id, NEW.user_id);
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_voice_text_access_insert ON channels;
CREATE TRIGGER trg_voice_text_access_insert
    AFTER INSERT ON channels
    FOR EACH ROW WHEN (NEW.voice_text_channel_id IS NOT NULL)
    EXECUTE FUNCTION voice_text_access_changed();

DROP TRIGGER IF EXISTS trg_voice_text_access_update ON channels;
CREATE TRIGGER trg_voice_text_access_update
    AFTER UPDATE ON channels
    FOR EACH ROW WHEN (
        (OLD.is_private, OLD.channel_group_id, OLD.permissions_synced, OLD.voice_text_channel_id)
        IS DISTINCT FROM
        (NEW.is_private, NEW.channel_group_id, NEW.permissions_synced, NEW.voice_text_channel_id))
    EXECUTE FUNCTION voice_text_access_changed();

DROP TRIGGER IF EXISTS trg_voice_text_access ON permission_overrides;
CREATE TRIGGER trg_voice_text_access
    AFTER INSERT OR UPDATE OR DELETE ON permission_overrides
    FOR EACH ROW EXECUTE FUNCTION voice_text_access_changed();

DROP TRIGGER IF EXISTS trg_voice_text_access ON channel_members;
CREATE TRIGGER trg_voice_text_access
    AFTER INSERT OR DELETE ON channel_members
    FOR EACH ROW EXECUTE FUNCTION voice_text_access_changed();

-- Chats that already differ: above all those left open when their voice
-- channel was made private, and those whose later members were never added.
SELECT sync_voice_text_channel(v.id, t.id)
  FROM channels v
  JOIN channels t ON t.id = v.voice_text_channel_id;

COMMIT;
