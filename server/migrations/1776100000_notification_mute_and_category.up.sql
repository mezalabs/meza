-- Discord-style notification settings: a category scope between server and
-- channel, mutes with an optional end time, the per-server mention suppress
-- flags and the per-server mobile push switch.
--
-- level becomes nullable: a row can hold only a mute (or only server flags)
-- and leave the level to the scope above it. NULL means "inherit".

ALTER TABLE notification_preferences
    DROP CONSTRAINT IF EXISTS notification_preferences_scope_type_check;
ALTER TABLE notification_preferences
    ADD CONSTRAINT notification_preferences_scope_type_check
    CHECK (scope_type IN ('global', 'server', 'category', 'channel'));

ALTER TABLE notification_preferences
    ALTER COLUMN level DROP NOT NULL,
    ALTER COLUMN level DROP DEFAULT;

ALTER TABLE notification_preferences
    ADD COLUMN IF NOT EXISTS muted             BOOLEAN NOT NULL DEFAULT false,
    -- NULL while muted means "until I turn it back on".
    ADD COLUMN IF NOT EXISTS mute_ends_at      TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS suppress_everyone BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS suppress_roles    BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS mobile_push       BOOLEAN NOT NULL DEFAULT true;

-- Mute and the server-only flags make no sense on the global row.
ALTER TABLE notification_preferences
    ADD CONSTRAINT notification_preferences_global_level_only
    CHECK (scope_type <> 'global'
           OR (NOT muted AND NOT suppress_everyone AND NOT suppress_roles AND mobile_push));
