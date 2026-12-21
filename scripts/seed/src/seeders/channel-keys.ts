import {
  generateChannelKey,
  wrapChannelKey,
  buildKeyWrapAAD,
} from '../lib/crypto.ts';
import type { SeedConfig } from '../lib/config.ts';
import { query } from '../lib/db.ts';
import { createKeyClient } from '../lib/rpc.ts';
import { log, logIndent } from '../lib/log.ts';
import type { SeededUser } from './users.ts';

export interface ChannelKeyInfo {
  channelId: string;
  key: Uint8Array;
  version: number;
}

const CHANNEL_TYPE_DM = 3;
const CHANNEL_TYPE_GROUP_DM = 4;

interface SeededChannel {
  id: string;
  name: string | null;
  type: number;
  is_private: boolean;
}

function isDM(ch: SeededChannel): boolean {
  return ch.type === CHANNEL_TYPE_DM || ch.type === CHANNEL_TYPE_GROUP_DM;
}

function label(ch: SeededChannel): string {
  return isDM(ch) ? `DM ${ch.id}` : `#${ch.name}`;
}

/** Who may hold the channel's key: user ID → signing public key. */
async function keyRecipients(
  keyClient: ReturnType<typeof createKeyClient>,
  ch: SeededChannel,
  users: Record<string, SeededUser>,
): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  if (isDM(ch) || ch.is_private) {
    const byId = new Map(Object.values(users).map((u) => [u.id, u]));
    const members = await query(`SELECT user_id FROM channel_members WHERE channel_id = $1`, [ch.id]);
    for (const { user_id } of members.rows as Array<{ user_id: string }>) {
      const u = byId.get(user_id);
      if (!u) throw new Error(`${label(ch)} has a member that is not a seed user`);
      out.set(u.id, u.identity.publicKey);
    }
    return out;
  }
  let cursor = '';
  do {
    const page = await keyClient.listMembersWithViewChannel({ channelId: ch.id, cursor });
    for (const m of page.members) {
      if (m.signingPublicKey.length > 0) out.set(m.userId, m.signingPublicKey);
    }
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

async function seededChannels(serverIds: string[], dmChannelIds: string[]): Promise<SeededChannel[]> {
  const rows = await query(
    `SELECT id, name, type, is_private FROM channels
     WHERE server_id = ANY($1) OR id = ANY($2)
     ORDER BY server_id NULLS LAST, position, id`,
    [serverIds, dmChannelIds],
  );
  return rows.rows as SeededChannel[];
}

/**
 * Give every seeded channel (text, voice, private, DM) a version-1 channel
 * key, the way the client does when it creates one
 * (client/packages/core/src/api/chat.ts, crypto/channel-keys.ts):
 *
 * - public server channels (text and voice): wrap for every member
 *   ListMembersWithViewChannel returns (provisionChannelKeyBatched);
 * - private channels: wrap for the channel's members only. The client
 *   provisions the creator and wraps for each member it adds; it never uses
 *   ListMembersWithViewChannel here, which does not apply channel
 *   membership and would include every server member;
 * - DMs: wrap for the participants (provisionChannelKey).
 *
 * The channels come from the database, not a list here, so a channel added
 * to the seed later gets a key too. Voice channels need one: joining voice
 * derives the frame key from the channel key.
 *
 * Returns channelId → key, for message and attachment encryption.
 */
export async function seedChannelKeys(
  config: SeedConfig,
  serverIds: string[],
  dmChannelIds: string[],
  users: Record<string, SeededUser>,
  // Who provisions the keys, as the creator would: a member of every
  // server and DM. alice in the default presets.
  callerName = 'alice',
): Promise<Map<string, ChannelKeyInfo>> {
  log('Distributing channel keys...');

  const keyMap = new Map<string, ChannelKeyInfo>();
  const keyClient = createKeyClient(config, users[callerName].accessToken);

  for (const ch of await seededChannels(serverIds, dmChannelIds)) {
    const channelKey = generateChannelKey();
    const keyVersion = 1;
    const recipients = await keyRecipients(keyClient, ch, users);
    const envelopes = await Promise.all(
      [...recipients].map(async ([userId, publicKey]) => ({
        userId,
        envelope: await wrapChannelKey(channelKey, publicKey, buildKeyWrapAAD(ch.id, publicKey)),
      })),
    );
    await keyClient.storeKeyEnvelopes({ channelId: ch.id, keyVersion, envelopes });

    keyMap.set(ch.id, { channelId: ch.id, key: channelKey, version: keyVersion });
    const kind = isDM(ch) ? 'dm' : ch.type === 2 ? 'voice' : ch.is_private ? 'private text' : 'text';
    logIndent(`${label(ch)} (${kind}) ... ${envelopes.length} envelopes stored`);
  }

  return keyMap;
}

/**
 * Fail the seed if any seeded channel has no key, or its latest version is
 * missing an envelope for someone who can read it, or has one for someone
 * who can't.
 */
export async function verifyChannelKeys(
  config: SeedConfig,
  serverIds: string[],
  dmChannelIds: string[],
  users: Record<string, SeededUser>,
): Promise<void> {
  const keyClient = createKeyClient(config, users.alice.accessToken);
  const channels = await seededChannels(serverIds, dmChannelIds);
  const problems: string[] = [];
  for (const ch of channels) {
    const latest = await query(
      `SELECT max(key_version) AS v FROM channel_key_envelopes WHERE channel_id = $1`,
      [ch.id],
    );
    const version = latest.rows[0].v as number | null;
    if (version === null) {
      problems.push(`${label(ch)}: no channel key`);
      continue;
    }
    const holders = await query(
      `SELECT user_id FROM channel_key_envelopes WHERE channel_id = $1 AND key_version = $2`,
      [ch.id, version],
    );
    const have = new Set((holders.rows as Array<{ user_id: string }>).map((r) => r.user_id));
    const should = new Set((await keyRecipients(keyClient, ch, users)).keys());
    const missing = [...should].filter((u) => !have.has(u));
    const extra = [...have].filter((u) => !should.has(u));
    if (missing.length > 0) problems.push(`${label(ch)}: no v${version} envelope for ${missing.join(', ')}`);
    if (extra.length > 0) problems.push(`${label(ch)}: v${version} envelope for non-members ${extra.join(', ')}`);
  }
  if (problems.length > 0) {
    throw new Error(`Channel keys incomplete:\n  ${problems.join('\n  ')}`);
  }
  logIndent(`all ${channels.length} channels keyed for exactly the members who can read them`);
}
