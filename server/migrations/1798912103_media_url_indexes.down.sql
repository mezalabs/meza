BEGIN;

DROP INDEX IF EXISTS idx_servers_icon_media;
DROP INDEX IF EXISTS idx_servers_banner_media;
DROP INDEX IF EXISTS idx_users_avatar_media;
DROP INDEX IF EXISTS idx_users_banner_media;
DROP INDEX IF EXISTS idx_webhooks_avatar_media;

COMMIT;
