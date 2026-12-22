import {
  classifyVoiceRejoinError,
  clearVoiceRejoin,
  getVoiceChannelState,
  isSessionReady,
  isVoiceRejoinFresh,
  loadVoiceRejoin,
  playSound,
  saveVoiceRejoin,
  useAuthStore,
  useChannelStore,
  useGatewayStore,
  useToastStore,
  useVoiceParticipantsStore,
  useVoiceStore,
  VOICE_REJOIN_DEADLINE_MS,
  VOICE_REJOIN_HEARTBEAT_MS,
  VOICE_REJOIN_STEP_TIMEOUT_MS,
  type VoiceRejoinRecord,
  voicePresenceOf,
  voiceRejoinDelay,
} from '@meza/core';
import { ConnectionState, type DisconnectReason } from 'livekit-client';
import { create } from 'zustand';
import { getVoiceRoom, isLocalMicOn } from '../utils/voiceControls.ts';
import { afterRoomDisconnect } from '../utils/voiceDisconnect.ts';
import { abandonJoin, joinVoice } from './useVoiceConnection.ts';

/**
 * Putting someone back into the voice channel they were in when the app went
 * away (restart, update, crash, reload) or the call dropped (lost connection).
 *
 * A record per account (@meza/core voice/rejoin) is written while the room is
 * up and removed whenever the user leaves on purpose: hanging up, joining
 * another channel, cancelling a rejoin, signing out, being removed or taken
 * over. A fresh record at sign-in, or a room lost for a reason that was not
 * deliberate, starts a rejoin. Each attempt waits for the gateway and the E2EE
 * session, holds a lock so only one window of this browser rejoins and none
 * while another window is in voice, and stands back while the server lists
 * this account in voice on another device. The connection this app left in
 * the room when it went away without hanging up (quit, crash) is recognised
 * by its LiveKit id and simply replaced. It backs off on failure, and within
 * VOICE_REJOIN_DEADLINE_MS either is back in the call or gives up and says so.
 */

/** The rejoin under way, for the voice bar's "Rejoining…" state. */
export const useVoiceRejoinStore = create<{
  pending: { channelId: string; channelName: string } | null;
}>(() => ({ pending: null }));

/** Bumped to stop the rejoin under way. */
let generation = 0;
/** Releases the voice lock this window holds, if any. */
let releaseLock: (() => void) | null = null;
/** Whether the room connected since the last rejoin began. */
let roomWasUp = false;
/** When this window last saved the record, to tell it from another's. */
let savedAt = 0;
/** When the room last connected, and how many rejoins in a row ended soon after. */
let connectedAt = 0;
let quickDrops = 0;

/** A room that stays up this long resets the count of quick drops. */
const STABLE_MS = 60_000;
/** Rejoins in a row, each dropped again soon after, before giving up. */
const MAX_QUICK_DROPS = 3;

const lockName = (userId: string) => `meza:voice:${userId}`;

/**
 * Hold the lock that says this window is in voice. `steal` takes it from
 * another window (joining by hand); otherwise it is only taken if free.
 * Resolves whether this window now holds it. Without Web Locks every window
 * acts as if it holds it.
 */
function holdVoiceLock(userId: string, steal: boolean): Promise<boolean> {
  if (releaseLock) return Promise.resolve(true);
  const locks = globalThis.navigator?.locks;
  if (!locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    let mine: (() => void) | null = null;
    locks
      .request(
        lockName(userId),
        steal ? { steal: true } : { ifAvailable: true },
        (lock) => {
          if (!lock) {
            resolve(false);
            return;
          }
          resolve(true);
          return new Promise<void>((release) => {
            mine = release;
            releaseLock = release;
          });
        },
      )
      // Stolen by another window: it holds it now.
      .catch(() => resolve(false))
      .finally(() => {
        if (releaseLock === mine) releaseLock = null;
      });
  });
}

function dropVoiceLock() {
  releaseLock?.();
  releaseLock = null;
}

const currentUserId = () => useAuthStore.getState().user?.id ?? null;

/** Stop the rejoin under way, if any. */
function cancelRejoin() {
  generation++;
  useVoiceRejoinStore.setState({ pending: null });
}

/** Rejoin the account's recorded call, if it is recent enough. */
function rejoinIfFresh(userId: string) {
  const record = loadVoiceRejoin(userId);
  if (record && isVoiceRejoinFresh(record, Date.now())) {
    startRejoin(userId, record);
  }
}

/**
 * Record the call this window is in. `unloading` saves it as the page goes
 * away, when the room may already be closing; otherwise only a room that is
 * up counts, so a room that never connects can't keep a rejoin going.
 */
export function saveVoiceSession(unloading = false) {
  const userId = currentUserId();
  const v = useVoiceStore.getState();
  if (!userId || !v.channelId) return;
  if (unloading) {
    if (v.status !== 'connected' && v.status !== 'reconnecting') return;
  } else {
    const state = getVoiceRoom()?.state;
    if (
      !state ||
      state === ConnectionState.Disconnected ||
      state === ConnectionState.Connecting
    ) {
      return;
    }
  }
  savedAt = Date.now();
  const participantSid =
    getVoiceRoom()?.localParticipant?.sid ||
    loadVoiceRejoin(userId)?.participantSid;
  saveVoiceRejoin(userId, {
    channelId: v.channelId,
    channelName: v.channelName ?? '',
    serverId: useChannelStore.getState().channelToServer[v.channelId] ?? null,
    muted: v.isDeafened ? v.preDeafenMuteState : !isLocalMicOn(),
    deafened: v.isDeafened,
    at: savedAt,
    ...(participantSid ? { participantSid } : {}),
  });
}

/** The room connected: record the call, so losing it from now on rejoins. */
export function onVoiceRoomConnected() {
  if (useVoiceRejoinStore.getState().pending && !roomWasUp) {
    playSound('call-connect');
  }
  roomWasUp = true;
  connectedAt = Date.now();
  saveVoiceSession();
}

/**
 * Whether a rejoin's room is still trying to connect, so its failing is one
 * more quiet attempt rather than a dropped call.
 */
export function isRejoinConnecting(): boolean {
  return !!useVoiceRejoinStore.getState().pending && !roomWasUp;
}

/**
 * Stop any rejoin and forget the call: the user left on purpose, or joined
 * something else.
 */
export function forgetVoiceRejoin() {
  cancelRejoin();
  if (useVoiceStore.getState().status === 'idle') dropVoiceLock();
  const userId = currentUserId();
  if (userId) clearVoiceRejoin(userId);
}

/** The LiveKit room ended. Decide whether to put the call back. */
export function onVoiceRoomDisconnected(reason: DisconnectReason | undefined) {
  const userId = currentUserId();
  if (!userId) return;
  const next = afterRoomDisconnect(reason);
  if (next === 'leave') {
    cancelRejoin();
    // Taken over by another window, which may have saved its own already.
    if (loadVoiceRejoin(userId)?.at === savedAt) clearVoiceRejoin(userId);
  } else if (next === 'rejoin' && roomWasUp) {
    quickDrops = Date.now() - connectedAt < STABLE_MS ? quickDrops + 1 : 0;
    // The server keeps dropping the call: stop putting it back.
    if (quickDrops >= MAX_QUICK_DROPS) {
      quickDrops = 0;
      clearVoiceRejoin(userId);
      return;
    }
    rejoinIfFresh(userId);
  }
}

function sleepUntil(done: () => boolean, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const end = Date.now() + ms;
    const tick = () => {
      if (done() || Date.now() >= end) resolve();
      else setTimeout(tick, Math.min(250, end - Date.now()));
    };
    tick();
  });
}

const isReady = () =>
  useGatewayStore.getState().status === 'connected' && isSessionReady();

type Attempt = 'joined' | 'retry' | 'gone' | 'taken';

/** A step of an attempt that took too long. */
class StepTimeout extends Error {}

/**
 * `p`, or a StepTimeout once VOICE_REJOIN_STEP_TIMEOUT_MS has passed, or the
 * rejoin's `deadline`, whichever comes first.
 */
function withinStep<T>(p: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new StepTimeout('voice rejoin step timed out')),
        Math.max(
          0,
          Math.min(VOICE_REJOIN_STEP_TIMEOUT_MS, deadline - Date.now()),
        ),
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/** How long a joined room gets to connect before the rejoin counts it done. */
const ROOM_CONNECT_TIMEOUT_MS = 20_000;

async function attemptRejoin(
  userId: string,
  record: VoiceRejoinRecord,
  live: () => boolean,
  current: () => boolean,
  deadline: number,
): Promise<Attempt> {
  // Another window of this browser is in voice, or is rejoining.
  if (!(await holdVoiceLock(userId, false))) return 'taken';

  const { byServer, channelToServer } = useChannelStore.getState();
  const serverId = channelToServer[record.channelId] ?? record.serverId;
  const channel = serverId
    ? byServer[serverId]?.find((c) => c.id === record.channelId)
    : undefined;
  // The server's channels are loaded and this one is gone or hidden now.
  if (serverId && byServer[serverId] && !channel) return 'gone';

  try {
    const { participants } = await withinStep(
      getVoiceChannelState(record.channelId),
      deadline,
    );
    const presence = voicePresenceOf(
      {
        ...useVoiceParticipantsStore.getState().byChannel,
        [record.channelId]: participants,
      },
      userId,
      record.channelId,
      record.participantSid,
    );
    // Another device is in voice in another channel: leave it be.
    if (presence === 'elsewhere') return 'taken';
    if (presence === 'here') {
      // Listed here as a connection other than the one this app left: another
      // device took the call over since. Joining would take it from them.
      const listedSids = participants
        .filter((p) => p.userId === userId)
        .map((p) => p.participantSid);
      if (record.participantSid && listedSids.every(Boolean)) return 'taken';
      // No ids to compare (a record from before connections were noted, or a
      // server that doesn't list them yet): another device, or this app's own
      // leftover, which LiveKit drops in a minute or so. Wait, within the
      // deadline.
      return 'retry';
    }
    // 'left-behind' is this app's own connection, which never hung up: the
    // join replaces it.
    if (!live()) return 'retry';

    const joined = await withinStep(
      joinVoice(record.channelId, channel?.name || record.channelName, {
        muted: record.muted,
        deafened: record.deafened,
      }),
      deadline,
    );
    // Cancelled, hung up or replaced by a join by hand on the way.
    if (!joined) return 'taken';
    // Joined once the room is up. LiveKit itself still unreachable ends the
    // room straight away, and that is one more failed attempt.
    await sleepUntil(
      () => roomWasUp || useVoiceStore.getState().status === 'idle',
      ROOM_CONNECT_TIMEOUT_MS,
    );
    if (roomWasUp || useVoiceStore.getState().status !== 'idle') {
      return 'joined';
    }
    useVoiceParticipantsStore
      .getState()
      .removeParticipant(record.channelId, userId);
    return 'retry';
  } catch (err) {
    // Only undo this attempt's own join, never one started by hand since.
    const v = useVoiceStore.getState();
    if (
      current() &&
      v.status === 'connecting' &&
      v.channelId === record.channelId
    ) {
      // A join still on its way must not connect after this.
      if (err instanceof StepTimeout) {
        abandonJoin();
        useVoiceParticipantsStore
          .getState()
          .removeParticipant(record.channelId, userId);
      }
      v.disconnect();
    }
    return classifyVoiceRejoinError(err);
  }
}

/** Say that the call could not be put back, so the bar's going is explained. */
function reportGaveUp(record: VoiceRejoinRecord, outcome: Attempt) {
  const name = record.channelName || 'the voice channel';
  useToastStore
    .getState()
    .addToast(
      outcome === 'gone'
        ? `Couldn't rejoin ${name}: it's gone or no longer open to you`
        : `Couldn't rejoin ${name}. Join it again from the sidebar.`,
      'error',
    );
}

function startRejoin(userId: string, record: VoiceRejoinRecord) {
  const run = ++generation;
  const deadline = Date.now() + VOICE_REJOIN_DEADLINE_MS;
  roomWasUp = false;
  const live = () =>
    run === generation &&
    currentUserId() === userId &&
    // Joining anything by hand ends the rejoin.
    useVoiceStore.getState().status === 'idle';
  useVoiceRejoinStore.setState({
    pending: { channelId: record.channelId, channelName: record.channelName },
  });

  void (async () => {
    let outcome: Attempt = 'retry';
    for (let attempt = 0; ; attempt++) {
      const ready = isReady();
      if (ready) {
        outcome = await attemptRejoin(
          userId,
          record,
          live,
          () => run === generation,
          deadline,
        );
        if (outcome !== 'retry' || run !== generation) break;
      }
      const delay = voiceRejoinDelay(attempt);
      const left = deadline - Date.now();
      if (
        delay === null ||
        left <= 0 ||
        !isVoiceRejoinFresh(record, Date.now())
      ) {
        break;
      }
      // Not ready yet: go as soon as it is.
      await sleepUntil(
        () => !live() || (!ready && isReady()),
        Math.min(delay, left),
      );
      if (!live()) break;
    }
    if (run !== generation || !live()) {
      // Superseded: keep no lock an idle window doesn't need.
      if (
        useVoiceStore.getState().status === 'idle' &&
        !useVoiceRejoinStore.getState().pending
      ) {
        dropVoiceLock();
      }
      if (run !== generation) return;
    }
    useVoiceRejoinStore.setState({ pending: null });
    if (outcome !== 'joined' && useVoiceStore.getState().status === 'idle') {
      dropVoiceLock();
    }
    // Gone, or given up: nothing left to put back. Taken by another window or
    // device: that one owns the record now.
    if (outcome === 'gone' || outcome === 'retry') {
      clearVoiceRejoin(userId);
      if (useVoiceStore.getState().status === 'idle') {
        reportGaveUp(record, outcome);
      }
    }
  })().catch(() => {});
}

/**
 * Start keeping the call's record, and rejoin the one the app lost when an
 * account with a fresh record is signed in. Returns a cleanup.
 */
export function initVoiceRejoin(): () => void {
  let userId = currentUserId();
  if (userId) rejoinIfFresh(userId);

  const unsubAuth = useAuthStore.subscribe((state) => {
    const next = state.user?.id ?? null;
    if (next === userId) return;
    // Signed out, or switched account: the old account's call is over.
    if (userId) clearVoiceRejoin(userId);
    cancelRejoin();
    dropVoiceLock();
    userId = next;
    if (next) rejoinIfFresh(next);
  });

  // In voice, this window holds the lock; out of it, it lets go.
  const unsubVoice = useVoiceStore.subscribe((state, prev) => {
    if (state.status === prev.status) {
      if (
        state.isDeafened !== prev.isDeafened ||
        state.preDeafenMuteState !== prev.preDeafenMuteState
      ) {
        saveVoiceSession();
      }
      return;
    }
    const id = currentUserId();
    if (state.status === 'idle') {
      // A lost room starts its rejoin right after this, and keeps the lock.
      setTimeout(() => {
        if (
          useVoiceStore.getState().status === 'idle' &&
          !useVoiceRejoinStore.getState().pending
        ) {
          dropVoiceLock();
        }
      });
    } else if (prev.status === 'idle' && id) {
      void holdVoiceLock(id, true);
    }
  });

  const heartbeat = setInterval(
    () => saveVoiceSession(),
    VOICE_REJOIN_HEARTBEAT_MS,
  );
  const onPageHide = () => saveVoiceSession(true);
  globalThis.addEventListener?.('pagehide', onPageHide);
  globalThis.addEventListener?.('beforeunload', onPageHide);

  return () => {
    cancelRejoin();
    unsubAuth();
    unsubVoice();
    clearInterval(heartbeat);
    globalThis.removeEventListener?.('pagehide', onPageHide);
    globalThis.removeEventListener?.('beforeunload', onPageHide);
  };
}
