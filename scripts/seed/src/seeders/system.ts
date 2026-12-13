import type { SeedConfig } from '../lib/config.ts';
import { buildKeyWrapAAD, generateChannelKey, wrapChannelKey } from '../lib/crypto.ts';
import { S1_CH_GENERAL, S1_CH_PREVIEWS, S1_CH_RANDOM, SERVER2_ID } from '../lib/ids.ts';
import { log, logIndent } from '../lib/log.ts';
import { createChatClient, createKeyClient } from '../lib/rpc.ts';
import type { ChannelKeyInfo } from './channel-keys.ts';
import { sendEncrypted } from './messages.ts';
import type { SeededUser } from './users.ts';

/**
 * Do the things that make the chat service post system messages, through
 * the same RPCs the client uses:
 *
 * - Test Server #general: charlie joins by invite, leaves, joins again and
 *   is kicked by bob (member join, leave, kick). The service allows one
 *   system message of a type per channel every 5 s, hence the wait.
 * - Meza Dev #general: alice sets the topic (channel update).
 * - Meza Dev #files: alice renames it #previews (channel update).
 * - Meza Dev #random: alice rotates the channel key to version 2 (key
 *   rotation), then bob sends a message encrypted with the new key.
 *
 * Also pins #general's welcome message. Pinning leaves no system message.
 */
export async function seedSystemEvents(
  config: SeedConfig,
  users: Record<string, SeededUser>,
  channelKeys: Map<string, ChannelKeyInfo>,
  welcomeMessageId: string,
): Promise<void> {
  const { alice, bob, charlie } = users;
  const aliceChat = createChatClient(config, alice.accessToken);
  const bobChat = createChatClient(config, bob.accessToken);
  const charlieChat = createChatClient(config, charlie.accessToken);

  log('Creating system messages...');

  const invite = await bobChat.createInvite({ serverId: SERVER2_ID, maxUses: 0, maxAgeSeconds: 0 });
  await charlieChat.joinServer({ inviteCode: invite.invite!.code });
  await charlieChat.leaveServer({ serverId: SERVER2_ID });
  await new Promise((r) => setTimeout(r, 5500));
  await charlieChat.joinServer({ inviteCode: invite.invite!.code });
  await bobChat.kickMember({ serverId: SERVER2_ID, userId: charlie.id });
  logIndent('Test Server #general ... charlie joined, left, joined, was kicked');

  await aliceChat.updateChannel({
    channelId: S1_CH_GENERAL,
    topic: 'Day-to-day talk about Meza. The welcome message is pinned.',
  });
  await aliceChat.updateChannel({ channelId: S1_CH_PREVIEWS, name: 'previews' });
  logIndent('Meza Dev ... #general topic set, #files renamed to #previews');

  // Rotate #random to a new key, wrapped for every member, the way the
  // client does after a member is removed.
  const old = channelKeys.get(S1_CH_RANDOM)!;
  const newKey = generateChannelKey();
  const envelopes = await Promise.all(
    [alice, bob, charlie].map(async (u) => ({
      userId: u.id,
      envelope: await wrapChannelKey(newKey, u.identity.publicKey, buildKeyWrapAAD(S1_CH_RANDOM, u.identity.publicKey)),
    })),
  );
  const rotated = await createKeyClient(config, alice.accessToken).rotateChannelKey({
    channelId: S1_CH_RANDOM,
    expectedVersion: old.version,
    envelopes,
  });
  const next: ChannelKeyInfo = { channelId: S1_CH_RANDOM, key: newKey, version: rotated.newVersion };
  channelKeys.set(S1_CH_RANDOM, next);
  await sendEncrypted(config, bob, next, `New key, same channel: this message is encrypted with key version ${next.version}.`);
  logIndent(`Meza Dev #random ... key rotated to version ${next.version}`);

  await aliceChat.pinMessage({ channelId: S1_CH_GENERAL, messageId: welcomeMessageId });
  logIndent('Meza Dev #general ... welcome message pinned');
}
