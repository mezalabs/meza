BEGIN;

-- Migration: media_url_indexes
-- All statements must be idempotent (use IF NOT EXISTS, IF EXISTS, ON CONFLICT, etc.)
--
-- Freeing a file (deleting an emoji, a sound, a server or an account) checks
-- that no server icon or banner, user avatar or banner, or webhook avatar
-- still links to it (releasable in internal/store/chat_store.go). Each check
-- looks its file's ID up here instead of scanning the three tables. A URL
-- links a file as /media/<id> or /media/<id>/thumb, so these index the ID
-- part, split_part(url, '/', 3), of uploaded files' URLs only; the check
-- repeats the same expression and LIKE so the planner can use them.

CREATE INDEX IF NOT EXISTS idx_servers_icon_media ON servers (split_part(icon_url, '/', 3)) WHERE icon_url LIKE '/media/%';
CREATE INDEX IF NOT EXISTS idx_servers_banner_media ON servers (split_part(banner_url, '/', 3)) WHERE banner_url LIKE '/media/%';
CREATE INDEX IF NOT EXISTS idx_users_avatar_media ON users (split_part(avatar_url, '/', 3)) WHERE avatar_url LIKE '/media/%';
CREATE INDEX IF NOT EXISTS idx_users_banner_media ON users (split_part(banner_url, '/', 3)) WHERE banner_url LIKE '/media/%';
CREATE INDEX IF NOT EXISTS idx_webhooks_avatar_media ON webhooks (split_part(avatar_url, '/', 3)) WHERE avatar_url LIKE '/media/%';

COMMIT;
