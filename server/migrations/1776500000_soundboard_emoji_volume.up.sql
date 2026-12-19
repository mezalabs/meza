-- A soundboard sound's emoji (a Unicode emoji or a custom emoji token,
-- <:name:id>; empty for none) and its playback volume, above 0 and at most 1.
ALTER TABLE soundboard_sounds
    ADD COLUMN emoji  TEXT NOT NULL DEFAULT '',
    ADD COLUMN volume REAL NOT NULL DEFAULT 1
        CONSTRAINT soundboard_volume_check CHECK (volume > 0 AND volume <= 1);
