ALTER TABLE notification_preferences
    DROP CONSTRAINT IF EXISTS notification_preferences_global_level_only;

ALTER TABLE notification_preferences
    DROP COLUMN IF EXISTS mobile_push,
    DROP COLUMN IF EXISTS suppress_roles,
    DROP COLUMN IF EXISTS suppress_everyone,
    DROP COLUMN IF EXISTS mute_ends_at,
    DROP COLUMN IF EXISTS muted;

-- Rows that only carried a mute or flags have nothing left to say.
DELETE FROM notification_preferences WHERE level IS NULL OR scope_type = 'category';

ALTER TABLE notification_preferences
    ALTER COLUMN level SET DEFAULT 'all',
    ALTER COLUMN level SET NOT NULL;

ALTER TABLE notification_preferences
    DROP CONSTRAINT IF EXISTS notification_preferences_scope_type_check;
ALTER TABLE notification_preferences
    ADD CONSTRAINT notification_preferences_scope_type_check
    CHECK (scope_type IN ('global', 'server', 'channel'));
