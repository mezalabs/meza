import { SOUND_TYPES, SOUNDS, type SoundType } from './catalog.ts';

class SoundManager {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private volume = 1;
  private buffers = new Map<SoundType, AudioBuffer>();
  private decoding = new Map<SoundType, Promise<AudioBuffer | null>>();
  private rawData = new Map<SoundType, ArrayBuffer>();
  private lastPlayed = new Map<SoundType, number>();
  private prefetchPromise: Promise<void> | null = null;

  /** Fetch raw sound data without creating an AudioContext. */
  async prefetch(): Promise<void> {
    if (this.prefetchPromise) return this.prefetchPromise;
    this.prefetchPromise = this.doPrefetch();
    return this.prefetchPromise;
  }

  private async doPrefetch(): Promise<void> {
    // Sounds can share a file; fetch each file once.
    const files = new Map<string, Promise<ArrayBuffer | null>>();
    const load = (url: string) => {
      let data = files.get(url);
      if (!data) {
        data = fetch(url).then((r) => (r.ok ? r.arrayBuffer() : null));
        files.set(url, data);
      }
      return data;
    };
    await Promise.all(
      SOUND_TYPES.map(async (type) => {
        try {
          const data = await load(SOUNDS[type].file);
          if (data) this.rawData.set(type, data);
        } catch {
          console.warn(`[SoundManager] Failed to load sound: ${type}`);
        }
      }),
    );
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx) return this.ctx;
    try {
      const ctx = new AudioContext();
      this.gain = ctx.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(ctx.destination);
      this.ctx = ctx;
    } catch (err) {
      console.warn('[SoundManager] Failed to create AudioContext:', err);
    }
    return this.ctx;
  }

  /** Decode a prefetched sound, once. Null if it isn't loaded or is broken. */
  private decode(
    ctx: AudioContext,
    type: SoundType,
  ): Promise<AudioBuffer | null> {
    const pending = this.decoding.get(type);
    if (pending) return pending;
    const raw = this.rawData.get(type);
    if (!raw) return Promise.resolve(null);
    const decoding = ctx
      .decodeAudioData(raw.slice(0))
      .then((buffer) => {
        this.buffers.set(type, buffer);
        this.rawData.delete(type);
        return buffer;
      })
      .catch(() => {
        console.warn(`[SoundManager] Failed to decode sound: ${type}`);
        return null;
      });
    this.decoding.set(type, decoding);
    return decoding;
  }

  /**
   * Decode every sound and start the AudioContext, so the next play() starts
   * at once. Call from a user gesture (browser autoplay policy).
   */
  async warm(): Promise<void> {
    const ctx = this.ensureContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
    await this.prefetch();
    await Promise.all(SOUND_TYPES.map((type) => this.decode(ctx, type)));
  }

  /** Play a notification sound if cooldown has elapsed. */
  async play(type: SoundType): Promise<void> {
    const last = this.lastPlayed.get(type) ?? 0;
    if (Date.now() - last < SOUNDS[type].cooldown) return;
    if (await this.start(type)) this.lastPlayed.set(type, Date.now());
  }

  /** Play a sound ignoring cooldown (for settings preview). */
  async preview(type: SoundType): Promise<void> {
    await this.start(type);
  }

  /** Runs without awaiting anything once the sound is decoded (see warm). */
  private async start(type: SoundType): Promise<boolean> {
    const ctx = this.ensureContext();
    if (!ctx || !this.gain) return false;
    const buffer = this.buffers.get(type) ?? (await this.decode(ctx, type));
    if (!buffer) return false;

    // Resume suspended AudioContext (browser autoplay policy)
    if (ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch {
        return false;
      }
    }

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.gain);
    source.start();
    return true;
  }

  /** Set notification sound volume (0.0 - 1.0). */
  setVolume(v: number): void {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.gain) this.gain.gain.value = this.volume;
  }
}

export const soundManager = new SoundManager();
