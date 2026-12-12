import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';

export interface VoiceChannelParticipant {
  userId: string;
  isMuted: boolean;
  isDeafened: boolean;
  isStreamingVideo: boolean;
}

/**
 * A participant as GetVoiceChannelState reports it. The server reads LiveKit's
 * participant list and never fills is_deafened: deafen exists only on the
 * clients in the room, so a snapshot keeps the store's.
 */
export type SnapshotParticipant = Pick<
  VoiceChannelParticipant,
  'userId' | 'isMuted' | 'isStreamingVideo'
>;

/** A participant as the LiveKit room reports it; fields left out keep the store's. */
export type RoomParticipant = Pick<VoiceChannelParticipant, 'userId'> &
  Partial<Omit<VoiceChannelParticipant, 'userId'>>;

/**
 * Who is in each voice channel, for the sidebar.
 *
 * Two sources write it. Live changes come from the LiveKit room the local
 * user is in (joins, leaves, mutes, the local user's own optimistic join), and
 * snapshots come from polling GetVoiceChannelState for every voice channel.
 * A snapshot is a list taken at some moment in the past: one requested before
 * a live change and answered after it must not undo that change. So every
 * live change and every snapshot request takes a tick of one clock; a
 * snapshot leaves alone each participant changed live after it was requested,
 * and is dropped outright when a newer snapshot of that channel has applied.
 */
export interface VoiceParticipantsState {
  byChannel: Record<string, VoiceChannelParticipant[]>;
  /** Ticks on every live change and every snapshot request. */
  clock: number;
  /** Per channel, per user: the clock of their last live change. */
  liveAt: Record<string, Record<string, number>>;
  /** Per channel: the request clock of the newest snapshot applied. */
  snapshotAt: Record<string, number>;
}

export interface VoiceParticipantsActions {
  /** Tick the clock for a snapshot about to be requested; pass the result to applySnapshot. */
  beginSnapshot: () => number;
  /**
   * Merge a GetVoiceChannelState answer requested at `requestedAt`. `pinned`
   * names a user who stays even if absent: the local user while they are
   * joining or in this channel, whom the server may not list yet.
   */
  applySnapshot: (
    channelId: string,
    participants: SnapshotParticipant[],
    requestedAt: number,
    pinned?: string | null,
  ) => void;
  /**
   * Replace a channel's list with the LiveKit room's own, as a live change.
   * For the room the local user is connected to, whose participants arrive
   * in the join response without ParticipantConnected events.
   */
  syncRoom: (channelId: string, participants: RoomParticipant[]) => void;
  upsertParticipant: (
    channelId: string,
    participant: VoiceChannelParticipant,
  ) => void;
  removeParticipant: (channelId: string, userId: string) => void;
  updateParticipant: (
    channelId: string,
    userId: string,
    patch: Partial<Omit<VoiceChannelParticipant, 'userId'>>,
  ) => void;
  clearChannel: (channelId: string) => void;
  clearAll: () => void;
}

function markLive(
  state: VoiceParticipantsState,
  channelId: string,
  userId: string,
) {
  state.clock += 1;
  let channel = state.liveAt[channelId];
  if (!channel) {
    channel = {};
    state.liveAt[channelId] = channel;
  }
  channel[userId] = state.clock;
}

/**
 * The list a snapshot leaves: the current list in its order, each entry
 * updated from the snapshot, kept as is, or dropped, then anyone new in the
 * snapshot appended in its order. Exported for tests.
 */
export function mergeSnapshot(
  current: readonly VoiceChannelParticipant[],
  snapshot: readonly SnapshotParticipant[],
  requestedAt: number,
  liveAt: Readonly<Record<string, number>>,
  pinned?: string | null,
): VoiceChannelParticipant[] {
  const changedSince = (userId: string) => (liveAt[userId] ?? 0) > requestedAt;
  const fromSnapshot = new Map(snapshot.map((p) => [p.userId, p]));
  const result: VoiceChannelParticipant[] = [];

  for (const existing of current) {
    const reported = fromSnapshot.get(existing.userId);
    fromSnapshot.delete(existing.userId);
    if (changedSince(existing.userId)) {
      result.push(existing);
    } else if (reported) {
      result.push({
        ...existing,
        isMuted: reported.isMuted,
        isStreamingVideo: reported.isStreamingVideo,
      });
    } else if (existing.userId === pinned) {
      result.push(existing);
    }
  }
  // Newcomers: in the snapshot, not the store. Skip anyone removed live since.
  for (const reported of fromSnapshot.values()) {
    if (changedSince(reported.userId)) continue;
    result.push({
      userId: reported.userId,
      isMuted: reported.isMuted,
      isStreamingVideo: reported.isStreamingVideo,
      isDeafened: false,
    });
  }
  return result;
}

export const useVoiceParticipantsStore = create<
  VoiceParticipantsState & VoiceParticipantsActions
>()(
  immer((set, get) => ({
    byChannel: {},
    clock: 0,
    liveAt: {},
    snapshotAt: {},

    beginSnapshot: () => {
      set((state) => {
        state.clock += 1;
      });
      return get().clock;
    },

    applySnapshot: (channelId, participants, requestedAt, pinned) => {
      set((state) => {
        if (requestedAt <= (state.snapshotAt[channelId] ?? 0)) return;
        state.snapshotAt[channelId] = requestedAt;
        state.byChannel[channelId] = mergeSnapshot(
          state.byChannel[channelId] ?? [],
          participants,
          requestedAt,
          state.liveAt[channelId] ?? {},
          pinned,
        );
      });
    },

    syncRoom: (channelId, participants) => {
      set((state) => {
        const current = state.byChannel[channelId] ?? [];
        const byId = new Map(current.map((p) => [p.userId, p]));
        const next = participants.map((p) => {
          const existing = byId.get(p.userId);
          markLive(state, channelId, p.userId);
          return {
            ...(existing ?? {
              isMuted: false,
              isDeafened: false,
              isStreamingVideo: false,
            }),
            ...p,
          };
        });
        const present = new Set(participants.map((p) => p.userId));
        for (const p of current) {
          if (!present.has(p.userId)) markLive(state, channelId, p.userId);
        }
        state.byChannel[channelId] = next;
      });
    },

    upsertParticipant: (channelId, participant) => {
      set((state) => {
        markLive(state, channelId, participant.userId);
        const list = state.byChannel[channelId];
        if (!list) {
          state.byChannel[channelId] = [participant];
          return;
        }
        const idx = list.findIndex((p) => p.userId === participant.userId);
        if (idx >= 0) {
          list[idx] = participant;
        } else {
          list.push(participant);
        }
      });
    },

    removeParticipant: (channelId, userId) => {
      set((state) => {
        markLive(state, channelId, userId);
        const list = state.byChannel[channelId];
        if (!list) return;
        const idx = list.findIndex((p) => p.userId === userId);
        if (idx >= 0) list.splice(idx, 1);
      });
    },

    updateParticipant: (channelId, userId, patch) => {
      set((state) => {
        const list = state.byChannel[channelId];
        if (!list) return;
        const p = list.find((p) => p.userId === userId);
        if (!p) return;
        markLive(state, channelId, userId);
        Object.assign(p, patch);
      });
    },

    clearChannel: (channelId) => {
      set((state) => {
        delete state.byChannel[channelId];
        delete state.liveAt[channelId];
        delete state.snapshotAt[channelId];
      });
    },

    clearAll: () => {
      set((state) => {
        state.byChannel = {};
        state.liveAt = {};
        state.snapshotAt = {};
      });
    },
  })),
);
