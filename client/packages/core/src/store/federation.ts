import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import type { Directory, Entry, Membership } from '../auth/spoke-directory.ts';
import { assertAttached, boundOwner, currentAuth, repository } from './auth.ts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SpokeConnectionStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'error';

export interface SpokeConnection extends Entry {
  /** Volatile identity of this join; survives token rotation and status updates. */
  connectionId: symbol;
  /** Volatile — always initialised as 'disconnected' on reload. */
  status: SpokeConnectionStatus;
  lastError: string | null;
}

export interface FederationState {
  /** Keyed by instanceUrl. */
  spokes: Record<string, SpokeConnection>;
  /** serverId → instanceUrl reverse index (derived, not persisted). */
  serverIndex: Record<string, string>;
}

export interface FederationActions {
  restore(directory: Directory): void;
  addSpoke(
    owner: string,
    spoke: Membership,
    recovering?: string,
  ): Promise<void>;
  removeSpoke(instanceUrl: string): Promise<void>;
  updateSpokeTokens(
    instanceUrl: string,
    accessToken: string,
    refreshToken: string,
  ): Promise<void>;
  updateSpokeStatus(
    instanceUrl: string,
    status: SpokeConnectionStatus,
    lastError?: string | null,
  ): void;
  reset(): void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Rebuild serverIndex from spokes map. */
function buildServerIndex(
  spokes: Record<string, SpokeConnection>,
): Record<string, string> {
  const idx: Record<string, string> = {};
  for (const s of Object.values(spokes)) {
    idx[s.serverId] = s.instanceUrl;
  }
  return idx;
}

function connected(entry: Entry): SpokeConnection {
  return {
    ...entry,
    connectionId: Symbol(),
    status: 'disconnected',
    lastError: null,
  };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

const initialState: FederationState = {
  spokes: {},
  serverIndex: {},
};

export const useFederationStore = create<FederationState & FederationActions>()(
  immer((set, get) => ({
    ...initialState,
    restore: (directory) => {
      const spokes = Object.fromEntries(
        Object.entries(directory).map(([url, entry]) => [
          url,
          connected(entry),
        ]),
      );
      set({ spokes, serverIndex: buildServerIndex(spokes) });
    },
    addSpoke: async (owner, spoke, recovering) => {
      assertAttached(owner);
      const entry = await repository().mutateSpoke(owner, {
        kind: 'join',
        spoke,
        recovering,
      });
      await currentAuth(owner);
      assertAttached(owner);
      if (!entry) throw new Error('Join not committed');
      set((state) => {
        state.spokes[spoke.instanceUrl] = connected(entry);
        state.serverIndex = buildServerIndex(state.spokes);
      });
    },
    removeSpoke: async (instanceUrl) => {
      const owner = boundOwner(),
        source = get().spokes[instanceUrl];
      if (!source) return;
      await repository().mutateSpoke(owner, {
        kind: 'remove',
        instanceUrl,
        joinId: source.joinId,
      });
      assertAttached(owner);
      set((state) => {
        if (state.spokes[instanceUrl]?.connectionId === source.connectionId) {
          delete state.spokes[instanceUrl];
          state.serverIndex = buildServerIndex(state.spokes);
        }
      });
    },
    updateSpokeTokens: async (instanceUrl, accessToken, refreshToken) => {
      const owner = boundOwner(),
        source = get().spokes[instanceUrl];
      if (!source) throw new Error('Spoke superseded');
      await repository().mutateSpoke(owner, {
        kind: 'rotate',
        instanceUrl,
        joinId: source.joinId,
        previous: source.refreshToken,
        accessToken,
        refreshToken,
      });
      assertAttached(owner);
      if (get().spokes[instanceUrl]?.connectionId !== source.connectionId)
        throw new Error('Spoke superseded');
      set((state) => {
        state.spokes[instanceUrl].accessToken = accessToken;
        state.spokes[instanceUrl].refreshToken = refreshToken;
      });
    },
    updateSpokeStatus: (instanceUrl, status, lastError) => {
      set((state) => {
        const spoke = state.spokes[instanceUrl];
        if (spoke) {
          spoke.status = status;
          spoke.lastError = lastError ?? null;
        }
      });
    },

    reset: () => {
      set(() => ({ ...initialState }));
    },
  })),
);
