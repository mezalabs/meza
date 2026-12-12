import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrateContentHint } from './streamSettings.ts';

describe('migrateContentHint', () => {
  it('moves settings saved before Auto existed to auto, except motion', () => {
    expect(migrateContentHint('detail', undefined)).toBe('auto');
    expect(migrateContentHint('motion', undefined)).toBe('motion');
  });

  it('keeps any choice saved since Auto existed', () => {
    expect(migrateContentHint('detail', 2)).toBe('detail');
    expect(migrateContentHint('motion', 2)).toBe('motion');
    expect(migrateContentHint('auto', 2)).toBe('auto');
  });
});

function stubStorage(initial: Record<string, string>) {
  const data = new Map(Object.entries(initial));
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => data.set(k, v),
    removeItem: (k: string) => data.delete(k),
  });
  return data;
}

async function loadStore() {
  vi.resetModules();
  return (await import('./streamSettings.ts')).useStreamSettingsStore;
}

describe('useStreamSettingsStore', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('defaults to auto', async () => {
    stubStorage({});
    expect((await loadStore()).getState().contentHint).toBe('auto');
  });

  it('migrates an old saved detail to auto and keeps the rest', async () => {
    stubStorage({
      'meza:stream_settings': JSON.stringify({
        preset: 'h720fps30',
        contentHint: 'detail',
        simulcast: true,
      }),
    });
    const s = (await loadStore()).getState();
    expect(s.contentHint).toBe('auto');
    expect(s.preset).toBe('h720fps30');
    expect(s.simulcast).toBe(true);
  });

  it('keeps an old saved motion', async () => {
    stubStorage({
      'meza:stream_settings': JSON.stringify({ contentHint: 'motion' }),
    });
    expect((await loadStore()).getState().contentHint).toBe('motion');
  });

  it('remembers an explicit detail chosen after the migration', async () => {
    const data = stubStorage({});
    (await loadStore()).getState().setContentHint('detail');
    expect(JSON.parse(data.get('meza:stream_settings') ?? '{}')).toMatchObject({
      contentHint: 'detail',
      contentHintVersion: 2,
    });
    expect((await loadStore()).getState().contentHint).toBe('detail');
  });

  it('shares audio with the call only when chosen, and remembers it', async () => {
    const data = stubStorage({
      'meza:stream_settings': JSON.stringify({ shareAudio: true }),
    });
    const store = await loadStore();
    expect(store.getState().shareAudio).toBe(true);
    expect(store.getState().shareAudioWithCall).toBe(false);
    store.getState().setShareAudioWithCall(true);
    expect(JSON.parse(data.get('meza:stream_settings') ?? '{}')).toMatchObject({
      shareAudio: true,
      shareAudioWithCall: true,
    });
    expect((await loadStore()).getState().shareAudioWithCall).toBe(true);
  });
});
