import type { SeedConfig } from '../lib/config.ts';
import {
  DEFAULT_EVERYONE_PERMS,
  HUB_CH_AFK,
  HUB_CH_AFK_TEXT,
  HUB_CH_FRIENDS,
  HUB_CH_GAMER,
  HUB_CH_GAMER_TEXT,
  HUB_CH_GENERAL,
  HUB_CH_VIP,
  HUB_CH_VIP_TEXT,
  HUB_SERVER_ID,
  SHOWCASE_USERS,
} from '../lib/ids.ts';
import { query } from '../lib/db.ts';
import { log, logBlank, logIndent } from '../lib/log.ts';
import { seedAvatars } from '../seeders/avatars.ts';
import { seedChannelKeys } from '../seeders/channel-keys.ts';
import { seedMessages } from '../seeders/messages.ts';
import {
  insertChannel,
  insertChannelMember,
  insertMember,
} from '../seeders/servers.ts';
import { seedUsers } from '../seeders/users.ts';

const TEXT = 1;
const VOICE = 2;

/** The real conversation, as written. */
const CONVERSATION = [
  {
    sender: 'grassman',
    text: 'How is it? I keep going back and forth on pulling the trigger because I have heard mixed things',
  },
  { sender: 'crobhu', text: 'its going good', replyToIndex: 0 },
  { sender: 'crobhu', text: 'runs really well' },
  { sender: 'crobhu', text: 'some really cool open world mechanics' },
  { sender: 'crobhu', text: 'massive game' },
  { sender: 'crobhu', text: 'you could spend hours catching bugs' },
  {
    sender: 'rebelmine',
    text: 'damn the game has that many bugs? not a good sign',
    replyToIndex: 5,
    reactions: [{ user: 'crobhu', emoji: '😂' }],
  },
];

/**
 * A voice channel and its companion text chat, as ChatService creates
 * them: the text channel first, under the same name, then the voice channel
 * pointing at it.
 */
async function insertVoiceChannel(
  voiceId: string,
  textId: string,
  name: string,
  position: number,
  isPrivate: boolean,
): Promise<void> {
  await insertChannel(textId, HUB_SERVER_ID, name, TEXT, 100 + position, isPrivate, false, null);
  // In one statement: channel names are unique per server except for a voice
  // channel that has its companion.
  await query(
    `INSERT INTO channels (id, server_id, name, type, position, is_private, is_default, voice_text_channel_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, false, $7, now(), now())
     ON CONFLICT (id) DO NOTHING`,
    [voiceId, HUB_SERVER_ID, name, VOICE, position, isPrivate, textId],
  );
}

/**
 * Showcase preset: the data the store screenshots are taken from
 * (client/e2e/screenshots). "the hub" and its #general conversation are a
 * real conversation between friends who use Meza, kept with their
 * permission. The photos they posted are left out: they showed a
 * third-party game, which the stores don't allow without the publisher's
 * permission.
 */
export async function runShowcase(config: SeedConfig): Promise<void> {
  const users = await seedUsers(config, SHOWCASE_USERS);
  const everyone = Object.keys(SHOWCASE_USERS);
  logBlank();

  // Their real profile pictures, used with their permission like the chat.
  await seedAvatars(config, users, {
    sbysb: new URL('../../assets/avatars/sbysb.png', import.meta.url),
    crobhu: new URL('../../assets/avatars/crobhu.png', import.meta.url),
    grassman: new URL('../../assets/avatars/grassman.png', import.meta.url),
    gorrila: new URL('../../assets/avatars/gorrila.png', import.meta.url),
    rebelmine: new URL('../../assets/avatars/rebelmine.png', import.meta.url),
  });
  logBlank();

  log('Creating "the hub"...');
  await query(
    `INSERT INTO servers (id, name, icon_url, owner_id, created_at, updated_at)
     VALUES ($1, 'the hub', '', $2, now(), now())
     ON CONFLICT (id) DO NOTHING`,
    [HUB_SERVER_ID, users.sbysb.id],
  );
  await query(
    `INSERT INTO roles (id, server_id, name, permissions, color, position, created_at)
     VALUES ($1, $1, '@everyone', $2, 0, 0, now())
     ON CONFLICT (id) DO NOTHING`,
    // Plus StreamVideo (1 << 10), as the server's SafeEveryonePermissions
    // grant: friends share their screens here.
    [HUB_SERVER_ID, DEFAULT_EVERYONE_PERMS | (1 << 10)],
  );
  for (const name of everyone) await insertMember(users[name].id, HUB_SERVER_ID);

  // No categories: the channel list groups them under Text and Voice.
  await insertChannel(HUB_CH_GENERAL, HUB_SERVER_ID, 'general', TEXT, 0, false, true, null);
  await insertChannel(HUB_CH_FRIENDS, HUB_SERVER_ID, 'friends-only', TEXT, 1, true, false, null);
  await insertVoiceChannel(HUB_CH_GAMER, HUB_CH_GAMER_TEXT, 'gamer-chat', 0, false);
  await insertVoiceChannel(HUB_CH_VIP, HUB_CH_VIP_TEXT, 'vip', 1, true);
  await insertVoiceChannel(HUB_CH_AFK, HUB_CH_AFK_TEXT, 'afk', 2, false);
  for (const name of everyone) await insertChannelMember(HUB_CH_FRIENDS, users[name].id);
  for (const name of ['sbysb', 'crobhu']) {
    await insertChannelMember(HUB_CH_VIP, users[name].id);
    await insertChannelMember(HUB_CH_VIP_TEXT, users[name].id);
  }
  logIndent('#general, #friends-only (private), gamer-chat, vip (private), afk');
  logBlank();

  // Every channel in the hub, voice and companion chats included: joining
  // voice derives the frame key from the voice channel's key.
  const channelKeys = await seedChannelKeys(config, [HUB_SERVER_ID], [], users, 'sbysb');
  logBlank();

  // Sent to #general, and its punchline to gamer-chat's companion chat,
  // where it runs under the call while crobhu streams. Only the end: shown
  // beside #general, the two chats shouldn't read the same.
  await seedMessages(
    config,
    [
      { channelId: HUB_CH_GENERAL, channelName: '#general (the hub)', messages: CONVERSATION },
      {
        channelId: HUB_CH_GAMER_TEXT,
        channelName: 'gamer-chat chat (the hub)',
        messages: [CONVERSATION[5], { ...CONVERSATION[6], replyToIndex: 0 }],
      },
    ],
    users,
    channelKeys,
  );
}
