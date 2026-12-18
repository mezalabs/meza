import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const STORAGE_KEY = 'meza:layout_preferences';

const auth = vi.hoisted(() => ({
  state: { owner: null as string | null, isAuthenticated: false },
  storePreference: vi.fn(),
}));

vi.mock('../auth.ts', () => ({
  useAuthStore: { getState: () => auth.state },
  repository: () => ({ storePreference: auth.storePreference }),
}));

function createLocalStorageStub() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
    clear: () => store.clear(),
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  } satisfies Storage;
}

describe('layoutPreferences store', () => {
  let storage: Storage;

  beforeEach(() => {
    storage = createLocalStorageStub();
    vi.stubGlobal('localStorage', storage);
    vi.resetModules();
    auth.state = { owner: null, isAuthenticated: false };
    auth.storePreference.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function loadCollapsed(stored?: string) {
    if (stored !== undefined) storage.setItem(STORAGE_KEY, stored);
    const { useLayoutPreferencesStore } = await import(
      '../layoutPreferences.ts'
    );
    return useLayoutPreferencesStore.getState().voiceLobbyCollapsed;
  }

  it('defaults to an expanded lobby', async () => {
    expect(await loadCollapsed()).toBe(false);
  });

  it('loads the stored choice', async () => {
    expect(await loadCollapsed('{"voiceLobbyCollapsed":true}')).toBe(true);
  });

  it.each([
    '',
    '{not json',
    'null',
    '[true]',
    'true',
    '{"voiceLobbyCollapsed":"yes"}',
    '{"voiceLobbyCollapsed":false}',
  ])('reads %j as an expanded lobby', async (stored) => {
    expect(await loadCollapsed(stored)).toBe(false);
  });

  it('reset restores defaults but leaves storage alone', async () => {
    storage.setItem(STORAGE_KEY, '{"voiceLobbyCollapsed":true}');
    const { useLayoutPreferencesStore } = await import(
      '../layoutPreferences.ts'
    );
    useLayoutPreferencesStore.getState().reset();
    expect(useLayoutPreferencesStore.getState().voiceLobbyCollapsed).toBe(
      false,
    );
    expect(storage.getItem(STORAGE_KEY)).not.toBeNull();
  });

  it('saves the choice for the signed-in owner', async () => {
    auth.state = { owner: 'owner-1', isAuthenticated: true };
    const { useLayoutPreferencesStore } = await import(
      '../layoutPreferences.ts'
    );
    useLayoutPreferencesStore.getState().setVoiceLobbyCollapsed(true);
    expect(useLayoutPreferencesStore.getState().voiceLobbyCollapsed).toBe(true);
    expect(auth.storePreference).toHaveBeenCalledWith(
      'owner-1',
      STORAGE_KEY,
      '{"voiceLobbyCollapsed":true,"hideOwnScreenShare":false}',
    );
  });

  it('changes only memory when signed out', async () => {
    const { useLayoutPreferencesStore } = await import(
      '../layoutPreferences.ts'
    );
    useLayoutPreferencesStore.getState().setVoiceLobbyCollapsed(true);
    expect(useLayoutPreferencesStore.getState().voiceLobbyCollapsed).toBe(true);
    expect(auth.storePreference).not.toHaveBeenCalled();
  });

  it('loads and resets hideOwnScreenShare', async () => {
    storage.setItem(STORAGE_KEY, '{"hideOwnScreenShare":true}');
    const { useLayoutPreferencesStore } = await import(
      '../layoutPreferences.ts'
    );
    expect(useLayoutPreferencesStore.getState().hideOwnScreenShare).toBe(true);
    expect(useLayoutPreferencesStore.getState().voiceLobbyCollapsed).toBe(
      false,
    );
    useLayoutPreferencesStore.getState().reset();
    expect(useLayoutPreferencesStore.getState().hideOwnScreenShare).toBe(false);
  });

  it('saves every field, so one setter keeps the other choice', async () => {
    auth.state = { owner: 'owner-1', isAuthenticated: true };
    storage.setItem(STORAGE_KEY, '{"voiceLobbyCollapsed":true}');
    const { useLayoutPreferencesStore } = await import(
      '../layoutPreferences.ts'
    );
    useLayoutPreferencesStore.getState().setHideOwnScreenShare(true);
    expect(auth.storePreference).toHaveBeenLastCalledWith(
      'owner-1',
      STORAGE_KEY,
      '{"voiceLobbyCollapsed":true,"hideOwnScreenShare":true}',
    );
  });
});
