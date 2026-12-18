import { describe, expect, it } from 'vitest';
import { createVoiceKey } from './voiceKey.ts';

function setup() {
  const keys: number[] = [];
  const voiceKey = createVoiceKey(async (key) => {
    keys.push(key.byteLength);
  });
  let hangUp = () => {};
  let failHangUp = () => {};
  const hungUp = new Promise<void>((resolve, reject) => {
    hangUp = resolve;
    failHangUp = () => reject(new Error('hang-up failed'));
  });
  return { keys, voiceKey, hungUp, hangUp, failHangUp };
}

describe('createVoiceKey', () => {
  it('keeps the key until the room has hung up', async () => {
    const { keys, voiceKey, hungUp, hangUp } = setup();
    await voiceKey.set(new ArrayBuffer(32));
    const cleared = voiceKey.clearAfter(hungUp);
    await Promise.resolve();
    expect(keys).toEqual([32]);
    hangUp();
    await cleared;
    expect(keys).toEqual([32, 0]);
  });

  it('leaves the key of a call joined during the hang-up', async () => {
    const { keys, voiceKey, hungUp, hangUp } = setup();
    await voiceKey.set(new ArrayBuffer(32));
    const cleared = voiceKey.clearAfter(hungUp);
    await voiceKey.set(new ArrayBuffer(16));
    hangUp();
    await cleared;
    expect(keys).toEqual([32, 16]);
  });

  it('clears the key when the hang-up fails', async () => {
    const { keys, voiceKey, hungUp, failHangUp } = setup();
    await voiceKey.set(new ArrayBuffer(32));
    const cleared = voiceKey.clearAfter(hungUp);
    failHangUp();
    await cleared;
    expect(keys).toEqual([32, 0]);
  });

  it('clears at once without a room', async () => {
    const { keys, voiceKey } = setup();
    await voiceKey.clearAfter(undefined);
    expect(keys).toEqual([0]);
  });
});
