import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const STORAGE_KEY = 'meza:layout_preferences';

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
});
