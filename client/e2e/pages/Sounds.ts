import type { Page } from '@playwright/test';

type SoundWindow = typeof globalThis & { __mezaE2ESounds?: string[] };

/**
 * Record each notification sound the page starts, by its file name under
 * /sounds/ ("stream-leave" for /sounds/stream-leave.wav). The app fetches
 * each file, decodes it and plays the decoded buffer; this follows a file to
 * its buffer by byte length. Files of equal length share a name of null and
 * are not recorded, so a sound is never counted as another.
 */
export async function installSoundProbe(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const played: string[] = [];
    (globalThis as SoundWindow).__mezaE2ESounds = played;
    const nameOfSize = new Map<number, string | null>();
    const nameOfBuffer = new WeakMap<AudioBuffer, string>();

    const arrayBuffer = Response.prototype.arrayBuffer;
    Response.prototype.arrayBuffer = async function (this: Response) {
      const data = await arrayBuffer.call(this);
      const name = /\/sounds\/([\w-]+)\.wav$/.exec(this.url)?.[1];
      if (name) {
        const seen = nameOfSize.get(data.byteLength);
        const clash = seen !== undefined && seen !== name;
        nameOfSize.set(data.byteLength, clash ? null : name);
      }
      return data;
    };

    const decode = BaseAudioContext.prototype.decodeAudioData;
    BaseAudioContext.prototype.decodeAudioData = function (
      this: BaseAudioContext,
      data: ArrayBuffer,
      ...rest: [DecodeSuccessCallback?, DecodeErrorCallback?]
    ) {
      // Read before decoding, which detaches the buffer.
      const name = nameOfSize.get(data.byteLength);
      const decoded = decode.call(this, data, ...rest);
      if (name) {
        decoded.then(
          (buffer) => nameOfBuffer.set(buffer, name),
          () => {},
        );
      }
      return decoded;
    };

    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (
      this: AudioBufferSourceNode,
      ...args: Parameters<AudioBufferSourceNode['start']>
    ) {
      const name = this.buffer && nameOfBuffer.get(this.buffer);
      if (name) played.push(name);
      return start.apply(this, args);
    };
  });
}

/** How many times the page has played the sound `name` so far. */
export async function soundCount(page: Page, name: string): Promise<number> {
  return page.evaluate(
    (n) =>
      ((globalThis as SoundWindow).__mezaE2ESounds ?? []).filter((s) => s === n)
        .length,
    name,
  );
}
