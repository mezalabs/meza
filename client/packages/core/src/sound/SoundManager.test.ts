import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SOUNDS } from './catalog.ts';

/** File and volume of every source started, in order. */
let started: { file: string; volume: number }[];

class FakeNode {
  gain = { value: 1 };
  buffer: { file: string } | null = null;
  next: FakeNode | null = null;
  connect(next: FakeNode) {
    this.next = next;
  }
  start() {
    started.push({
      file: this.buffer?.file ?? '',
      volume: this.next?.gain.value ?? Number.NaN,
    });
  }
}

class FakeAudioContext {
  state = 'running';
  destination = new FakeNode();
  createGain = () => new FakeNode();
  createBufferSource = () => new FakeNode();
  async decodeAudioData(raw: ArrayBuffer) {
    await new Promise((r) => setTimeout(r, 1));
    return { file: new TextDecoder().decode(raw) };
  }
}

async function loadManager() {
  vi.resetModules();
  return (await import('./SoundManager.ts')).soundManager;
}

describe('SoundManager', () => {
  beforeEach(() => {
    started = [];
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => new Response(url)),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('applies the volume set before the first sound', async () => {
    const manager = await loadManager();
    manager.setVolume(0.7);
    await manager.prefetch();
    await manager.play('stream-start');
    expect(started).toEqual([
      { file: SOUNDS['stream-start'].file, volume: 0.7 },
    ]);
  });

  it('plays a second sound that arrives while the first is decoding', async () => {
    const manager = await loadManager();
    await manager.prefetch();
    await Promise.all([manager.play('mute'), manager.play('deafen')]);
    expect(started.map((s) => s.file).sort()).toEqual([
      SOUNDS.deafen.file,
      SOUNDS.mute.file,
    ]);
  });

  it('starts synchronously once warm, with no cooldown for push-to-talk', async () => {
    const manager = await loadManager();
    await manager.warm();
    void manager.play('ptt-start');
    void manager.play('ptt-stop');
    void manager.play('ptt-start');
    expect(started.map((s) => s.file)).toEqual([
      SOUNDS['ptt-start'].file,
      SOUNDS['ptt-stop'].file,
      SOUNDS['ptt-start'].file,
    ]);
  });

  it('holds a sound back during its cooldown', async () => {
    const manager = await loadManager();
    await manager.warm();
    await manager.play('voice-join');
    await manager.play('voice-join');
    expect(started).toHaveLength(1);
  });

  it('fetches a file two sounds share once', async () => {
    const manager = await loadManager();
    await manager.warm();
    const urls = vi.mocked(fetch).mock.calls.map(([url]) => url);
    expect(new Set(urls).size).toBe(urls.length);
    await manager.play('voice-join');
    await manager.play('call-connect');
    expect(started).toHaveLength(2);
  });
});
