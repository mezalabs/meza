import { Code, ConnectError } from '@connectrpc/connect';

/**
 * What it takes to put someone back into the voice channel they were in when
 * the app went away: restarted, updated, crashed, reloaded or lost its
 * connection. One record per account, written while in a call and removed
 * when they leave on purpose.
 */
export interface VoiceRejoinRecord {
  channelId: string;
  channelName: string;
  serverId: string | null;
  /** The microphone they chose; while deafened, the one they had before. */
  muted: boolean;
  deafened: boolean;
  /** When the call was last known to be up (ms since epoch). */
  at: number;
}

/**
 * How long after the call was last seen up a rejoin still happens. A restart,
 * an update or a crash and relaunch is back within a minute or two; after ten
 * the conversation has moved on, and opening someone's microphone into a room
 * they have forgotten about would be the bigger surprise.
 */
export const VOICE_REJOIN_TTL_MS = 10 * 60_000;

/** How often a live call refreshes its record, so a crash leaves a recent one. */
export const VOICE_REJOIN_HEARTBEAT_MS = 15_000;

/**
 * Waits between attempts, about a minute in all: long enough for a network
 * that is still coming up, and for LiveKit to drop the participant a crash
 * left behind (it times out in well under a minute). Then give up.
 */
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

/** A record from a clock this far ahead is not trusted. */
const MAX_CLOCK_SKEW_MS = 60_000;

export function voiceRejoinKey(userId: string): string {
  return `meza:voice-rejoin:${userId}`;
}

/** The record in `raw`, or null if it is missing or malformed. */
export function parseVoiceRejoinRecord(
  raw: string | null,
): VoiceRejoinRecord | null {
  if (!raw) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Record<string, unknown>;
  if (
    typeof r.channelId !== 'string' ||
    !r.channelId ||
    typeof r.channelName !== 'string' ||
    (r.serverId !== null && typeof r.serverId !== 'string') ||
    typeof r.muted !== 'boolean' ||
    typeof r.deafened !== 'boolean' ||
    typeof r.at !== 'number' ||
    !Number.isFinite(r.at)
  ) {
    return null;
  }
  return {
    channelId: r.channelId,
    channelName: r.channelName,
    serverId: r.serverId,
    muted: r.muted,
    deafened: r.deafened,
    at: r.at,
  };
}

/** Whether the call ended recently enough to go back into it. */
export function isVoiceRejoinFresh(
  record: VoiceRejoinRecord,
  now: number,
): boolean {
  const age = now - record.at;
  return age >= -MAX_CLOCK_SKEW_MS && age <= VOICE_REJOIN_TTL_MS;
}

/** The wait before retry number `attempt` (0-based), or null to give up. */
export function voiceRejoinDelay(attempt: number): number | null {
  return BACKOFF_MS[attempt] ?? null;
}

/**
 * Whether a failed join means the channel is no longer theirs to join
 * (deleted, access lost, signed out) or may work if tried again (no network,
 * server down, keys not fetched yet).
 */
export function classifyVoiceRejoinError(err: unknown): 'gone' | 'retry' {
  if (err instanceof ConnectError) {
    switch (err.code) {
      case Code.NotFound:
      case Code.PermissionDenied:
      case Code.InvalidArgument:
      case Code.Unauthenticated:
        return 'gone';
    }
  }
  return 'retry';
}

/**
 * Where else the server says this account is in voice, from the sidebar's
 * participant lists: 'here' when already in the channel to rejoin (another
 * device, or what a crash left behind), 'elsewhere' when in another channel
 * (another device, for sure), or null.
 */
export function voicePresenceOf(
  byChannel: Record<string, ReadonlyArray<{ userId: string }>>,
  userId: string,
  channelId: string,
): 'here' | 'elsewhere' | null {
  let found: 'here' | 'elsewhere' | null = null;
  for (const [id, participants] of Object.entries(byChannel)) {
    if (!participants.some((p) => p.userId === userId)) continue;
    if (id !== channelId) return 'elsewhere';
    found = 'here';
  }
  return found;
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadVoiceRejoin(userId: string): VoiceRejoinRecord | null {
  try {
    return parseVoiceRejoinRecord(
      storage()?.getItem(voiceRejoinKey(userId)) ?? null,
    );
  } catch {
    return null;
  }
}

export function saveVoiceRejoin(userId: string, record: VoiceRejoinRecord) {
  try {
    storage()?.setItem(voiceRejoinKey(userId), JSON.stringify(record));
  } catch {
    // Full or denied storage: the call goes on, it just won't come back.
  }
}

export function clearVoiceRejoin(userId: string) {
  try {
    storage()?.removeItem(voiceRejoinKey(userId));
  } catch {
    // Nothing stored to worry about.
  }
}
