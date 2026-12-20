import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  describeExit,
  parseReady,
  ShareAudioHelper,
} from './linuxShareAudio.js';

/**
 * A stand-in for meza-share-audio that speaks its protocol. Its behaviour is
 * the first argument: ok, crash (exits 1 after ready), silent (never ready),
 * nopw (exits 2), hang (ignores stdin and SIGTERM).
 */
const FAKE = `
  const [mode, flag, pid] = process.argv.slice(1);
  if (flag === '--probe') process.exit(mode === 'nopw' ? 2 : 0);
  if (mode === 'nopw') { console.error('no PipeWire'); process.exit(2); }
  if (mode !== 'silent') console.log('ready Meza screen share audio for ' + pid);
  if (mode === 'crash') setTimeout(() => process.exit(1), 50);
  if (mode === 'hang') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
  else process.stdin.on('end', () => process.exit(0)).resume();
`;

const fake = (mode: string) => (_file: string, args: readonly string[]) =>
  spawn(process.execPath, ['-e', FAKE, mode, ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

let helper: ShareAudioHelper | null = null;
const logs: string[] = [];
function use(mode: string) {
  logs.length = 0;
  helper = new ShareAudioHelper('meza-share-audio', 4242, fake(mode), (l) =>
    logs.push(l),
  );
  return helper;
}
afterEach(() => helper?.stop());

describe('parseReady', () => {
  it('reads the label', () => {
    expect(parseReady('ready Meza screen share audio (2)\n')).toBe(
      'Meza screen share audio (2)',
    );
    expect(parseReady('readyish')).toBeNull();
    expect(parseReady('')).toBeNull();
  });
});

describe('describeExit', () => {
  it('names the helper exit codes', () => {
    expect(describeExit(2, null)).toBe('no PipeWire');
    expect(describeExit(127, null)).toBe('missing libpipewire');
    expect(describeExit(null, 'SIGKILL')).toBe('killed by SIGKILL');
    expect(describeExit(9, null)).toBe('exit code 9');
  });
});

describe('ShareAudioHelper', () => {
  it('probes once', async () => {
    const run = vi.fn(fake('ok'));
    helper = new ShareAudioHelper('x', 1, run, () => {});
    expect(await helper.available()).toBe(true);
    expect(await helper.available()).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it('is unavailable without PipeWire or without the helper', async () => {
    expect(await use('nopw').available()).toBe(false);
    helper = new ShareAudioHelper(
      '/nonexistent/meza-share-audio',
      1,
      undefined,
      () => {},
    );
    expect(await helper.available()).toBe(false);
  });

  it('starts with Meza left out, and two shares one after the other', async () => {
    const h = use('ok');
    for (let i = 0; i < 2; i++) {
      const ended = vi.fn();
      expect(await h.start(ended)).toEqual({
        label: 'Meza screen share audio for 4242',
      });
      h.stop();
      await new Promise((r) => setTimeout(r, 100));
      expect(ended).not.toHaveBeenCalled();
    }
  });

  it('reports a helper that dies mid-share, once', async () => {
    const ended = vi.fn();
    expect(await use('crash').start(ended)).toHaveProperty('label');
    await vi.waitFor(() =>
      expect(ended).toHaveBeenCalledWith('a PipeWire error'),
    );
    expect(ended).toHaveBeenCalledOnce();
  });

  it('fails a start without PipeWire, a missing helper, or one never ready', async () => {
    expect(await use('nopw').start(() => {})).toEqual({ error: 'no PipeWire' });
    expect(logs).toContain('no PipeWire');
    helper = new ShareAudioHelper(
      '/nonexistent/meza-share-audio',
      1,
      undefined,
      () => {},
    );
    expect(await helper.start(() => {})).toHaveProperty('error');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const pending = use('silent').start(() => {});
      await vi.advanceTimersByTimeAsync(5000);
      expect(await pending).toEqual({ error: 'not ready in time' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('kills a helper that ignores stop', async () => {
    const h = use('hang');
    const run = vi.fn(fake('hang'));
    helper = new ShareAudioHelper('x', 1, run, () => {});
    await helper.start(() => {});
    const child = run.mock.results[0].value;
    const exited = new Promise((r) =>
      child.once('exit', (_c: unknown, s: unknown) => r(s)),
    );
    helper.stop();
    expect(await exited).toBe('SIGKILL');
    h.stop();
  });
});
