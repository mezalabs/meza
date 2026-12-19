import { beforeEach, describe, expect, it } from 'vitest';
import {
  type CharKey,
  type KeySource,
  parseBinds,
  VoiceHotkeys,
} from './voiceHotkeys.js';

const CTRL = 0x11;
const SHIFT = 0x10;
const LWIN = 0x5b;
const M = 0x4d;
const V = 0x56;

/** US layout, as far as the tests need it. */
const US: Record<string, CharKey> = {
  '.': { vk: 0xbe, modifiers: 0, decimal: true },
  ',': { vk: 0xbc, modifiers: 0, decimal: false },
  '8': { vk: 0x38, modifiers: 0, decimal: false },
  '*': { vk: 0x38, modifiers: 1, decimal: false },
  '?': { vk: 0xbf, modifiers: 1, decimal: false },
};

class FakeKeys implements KeySource {
  watch: readonly number[] | null = null;
  private onKey: (vk: number, down: boolean) => void = () => {};
  start(
    watch: readonly number[],
    onKey: (vk: number, down: boolean) => void,
  ): void {
    this.watch = watch;
    this.onKey = onKey;
  }
  stop(): void {
    this.watch = null;
  }
  async charToKey(char: string): Promise<CharKey | null> {
    return US[char] ?? null;
  }
  down(...vks: number[]): void {
    for (const vk of vks) if (this.watch?.includes(vk)) this.onKey(vk, true);
  }
  up(...vks: number[]): void {
    for (const vk of vks) if (this.watch?.includes(vk)) this.onKey(vk, false);
  }
}

let keys: FakeKeys;
let events: string[];
let hotkeys: VoiceHotkeys;
beforeEach(() => {
  keys = new FakeKeys();
  events = [];
  hotkeys = new VoiceHotkeys(keys, (e) => events.push(`${e.phase} ${e.id}`));
});

describe('VoiceHotkeys', () => {
  it('fires a combination once, however long it is held', async () => {
    await hotkeys.setBinds([{ id: 'toggle-mute', keys: 'ctrl+shift+m' }]);
    keys.down(CTRL, M);
    keys.up(M);
    expect(events).toEqual([]);
    keys.down(SHIFT, M, M, M);
    expect(events).toEqual(['press toggle-mute']);
  });

  it('ends a hold with its key, whatever the modifiers do', async () => {
    await hotkeys.setBinds([{ id: 'push-to-mute', keys: 'ctrl+v' }]);
    keys.down(CTRL, V);
    keys.up(CTRL);
    expect(events).toEqual(['press push-to-mute']);
    keys.up(V);
    expect(events).toEqual(['press push-to-mute', 'release push-to-mute']);
  });

  it('watches only the bound keys and modifiers, and nothing without binds', async () => {
    await hotkeys.setBinds([{ id: 'push-to-mute', keys: 'v' }]);
    expect([...(keys.watch ?? [])].sort((a, b) => a - b)).toEqual([
      SHIFT,
      CTRL,
      0x12,
      V,
      LWIN,
      0x5c,
    ]);
    await hotkeys.setBinds([]);
    expect(keys.watch).toBeNull();
  });

  it('works for a single key while sprinting, but not with the Windows key', async () => {
    await hotkeys.setBinds([{ id: 'push-to-mute', keys: 'v' }]);
    keys.down(SHIFT, V);
    keys.up(V, SHIFT);
    expect(events).toEqual(['press push-to-mute', 'release push-to-mute']);
    keys.down(LWIN, V);
    expect(events).toHaveLength(2);
  });

  it('prefers the exact combination over a single key', async () => {
    await hotkeys.setBinds([
      { id: 'push-to-mute', keys: 'm' },
      { id: 'toggle-mute', keys: 'ctrl+shift+m' },
    ]);
    keys.down(CTRL, SHIFT, M);
    expect(events).toEqual(['press toggle-mute']);
  });

  it('releases a held bind when stopped, rebound or told to', async () => {
    const bind = { id: 'push-to-mute', keys: 'v' };
    for (const release of [
      () => hotkeys.stop(),
      () => hotkeys.setBinds([{ ...bind, keys: 'f9' }]),
      () => hotkeys.releaseAll(),
    ]) {
      events.length = 0;
      await hotkeys.setBinds([bind]);
      keys.down(V);
      await release();
      expect(events).toEqual(['press push-to-mute', 'release push-to-mute']);
      keys.up(V);
      expect(events).toHaveLength(2);
    }
  });

  it('stays stopped when stopped during a layout lookup', async () => {
    const setting = hotkeys.setBinds([{ id: 'push-to-mute', keys: '8' }]);
    hotkeys.stop();
    await setting;
    expect(keys.watch).toBeNull();
  });

  it('finds keys by layout, and on the number pad', async () => {
    const pressed = async (bind: string, ...vks: number[]) => {
      await hotkeys.setBinds([{ id: 'toggle-mute', keys: bind }]);
      events.length = 0;
      keys.down(...vks);
      return events.length === 1;
    };
    expect(await pressed('shift+?', SHIFT, 0xbf)).toBe(true);
    expect(await pressed('8', 0x38)).toBe(true);
    expect(await pressed('8', 0x68)).toBe(true);
    // Recorded on the number pad: the main 8 key must not set it off.
    expect(await pressed('*', 0x6a)).toBe(true);
    expect(await pressed('*', 0x38)).toBe(false);
    // The layout says what the number pad's decimal key types.
    expect(await pressed('.', 0x6e)).toBe(true);
    expect(await pressed(',', 0x6e)).toBe(false);
    expect(await pressed('f13', 0x7c)).toBe(true);
    // Nothing to watch for a key we can't place.
    expect(await pressed('dead', 0x38)).toBe(false);
    expect(keys.watch).toBeNull();
  });
});

describe('parseBinds', () => {
  it('takes voice binds only', () => {
    const mute = { id: 'toggle-mute', keys: 'f9' };
    expect(parseBinds([mute])).toEqual([mute]);
    expect(parseBinds([])).toEqual([]);
    for (const bad of [
      null,
      'f9',
      [null],
      [mute, mute],
      [{ id: 'mark-channel-read', keys: 'escape' }],
      [{ id: 'toggle-mute', keys: 9 }],
      [{ id: 'toggle-mute', keys: 'a'.repeat(65) }],
    ]) {
      expect(parseBinds(bad)).toBeNull();
    }
  });
});
