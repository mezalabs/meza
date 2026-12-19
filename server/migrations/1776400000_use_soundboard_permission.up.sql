-- Use Soundboard (1 << 32) is on for @everyone by default, so playing sounds
-- keeps working in servers created before the permission existed. The
-- @everyone role's ID is its server's ID.
UPDATE roles SET permissions = permissions | 4294967296 WHERE id = server_id;
