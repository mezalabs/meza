BEGIN;

-- Migration: clear_departed_member_overrides
-- All statements must be idempotent (use IF NOT EXISTS, IF EXISTS, ON CONFLICT, etc.)
--
-- Leaving a server (or being kicked or banned) now clears what the user's own
-- permission overrides there allow, so rejoining gives no channel back; what
-- they deny stays. This does the same, once, for everyone who left before:
-- user overrides on a server they are no longer a member of. It also drops
-- their private channel memberships and key envelopes there, which
-- FederationLeave used to leave behind.
--
-- Voice channels' text chats are left out: the voice_text_access trigger
-- copies each voice channel's change to its chat, so access writes always go
-- voice first, then chat (see notTextChat in internal/store/chat_store.go).

CREATE TEMP TABLE departed_overrides ON COMMIT DROP AS
SELECT po.id
  FROM permission_overrides po
  LEFT JOIN channels c ON c.id = po.channel_id
  LEFT JOIN channel_groups g ON g.id = po.channel_group_id
 WHERE po.user_id IS NOT NULL
   AND COALESCE(c.server_id, g.server_id) IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM channels v WHERE v.voice_text_channel_id = po.channel_id)
   AND NOT EXISTS (SELECT 1 FROM members m
                    WHERE m.server_id = COALESCE(c.server_id, g.server_id) AND m.user_id = po.user_id);

DELETE FROM permission_overrides
 WHERE deny = 0 AND id IN (SELECT id FROM departed_overrides);

UPDATE permission_overrides SET allow = 0
 WHERE allow <> 0 AND id IN (SELECT id FROM departed_overrides);

DELETE FROM channel_members cm
 USING channels c
 WHERE cm.channel_id = c.id AND c.server_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM channels v WHERE v.voice_text_channel_id = c.id)
   AND NOT EXISTS (SELECT 1 FROM members m WHERE m.server_id = c.server_id AND m.user_id = cm.user_id);

DELETE FROM channel_key_envelopes cke
 USING channels c
 WHERE cke.channel_id = c.id AND c.server_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM members m WHERE m.server_id = c.server_id AND m.user_id = cke.user_id);

COMMIT;
