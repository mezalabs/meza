import type { SeedConfig } from '../lib/config.ts';
import {
  S1_CH_GENERAL,
  S1_CH_RANDOM,
  S2_CH_GENERAL,
  SERVER1_ID,
  SERVER2_ID,
} from '../lib/ids.ts';
import { log, logBlank } from '../lib/log.ts';
import { seedUsers } from '../seeders/users.ts';
import { seedServers } from '../seeders/servers.ts';
import { seedFriends } from '../seeders/friends.ts';
import { seedChannelKeys, verifyChannelKeys } from '../seeders/channel-keys.ts';
import { seedDMs } from '../seeders/dms.ts';
import { getConversations, getDMConversations, seedMessages } from '../seeders/messages.ts';
import { seedExtras } from '../seeders/extras.ts';
import { seedAttachments, seedEmojiAndMenus } from '../seeders/rich.ts';
import { seedSystemEvents } from '../seeders/system.ts';

/**
 * Full preset: users + servers + friends + DMs + channel keys + messages +
 * extras (invite, webhooks) + custom emoji, attachments and system messages,
 * so every message menu and file preview has something to act on.
 */
export async function runFull(config: SeedConfig): Promise<void> {
  // 1. Create users with proper key bundles
  const users = await seedUsers(config);
  logBlank();

  // 2. Create servers, channels, roles, members
  await seedServers(users);
  logBlank();

  // 3. Create friend relationships
  await seedFriends(users);
  logBlank();

  // 4. Create DM channels
  const dmChannels = await seedDMs(config, users);
  logBlank();

  // 5. Give every seeded channel a key (text, voice, private, DMs), the
  //    way the client does when it creates a channel
  const seedServerIds = [SERVER1_ID, SERVER2_ID];
  const dmChannelIds = [dmChannels.aliceBob, dmChannels.aliceCharlie];
  const channelKeys = await seedChannelKeys(config, seedServerIds, dmChannelIds, users);
  logBlank();

  // 6. Send encrypted messages
  const serverConversations = getConversations({
    s1General: S1_CH_GENERAL,
    s1Random: S1_CH_RANDOM,
    s2General: S2_CH_GENERAL,
  });
  const dmConversationScripts = getDMConversations({
    aliceBob: dmChannels.aliceBob,
    aliceCharlie: dmChannels.aliceCharlie,
  });
  const sent = await seedMessages(config, [...serverConversations, ...dmConversationScripts], users, channelKeys);
  logBlank();

  // 7. Create invite + webhooks, and post through the webhooks
  const { inviteCode } = await seedExtras(config, users);
  logBlank();

  // 8. Custom emoji, and messages with reactions, links, invite, mentions
  await seedEmojiAndMenus(config, users, channelKeys, inviteCode);
  logBlank();

  // 9. Attachments of every preview type in #previews
  await seedAttachments(config, users, channelKeys);
  logBlank();

  // 10. Joins, leaves, kicks, channel edits, a key rotation, a pin
  await seedSystemEvents(config, users, channelKeys, sent.get(S1_CH_GENERAL)![0]);
  logBlank();

  // 11. Every channel still has a current key for everyone who can view it
  log('Checking channel keys...');
  await verifyChannelKeys(config, seedServerIds, dmChannelIds, users);
}
