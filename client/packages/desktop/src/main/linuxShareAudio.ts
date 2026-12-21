import { type ChildProcess, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

/**
 * System audio for a Linux screen share without Meza's own, through
 * meza-share-audio (native/share-audio.c, which documents its protocol).
 *
 * Chromium can't leave its own audio out of a Linux share as it does on
 * Windows 11 and macOS. The helper makes a PipeWire virtual microphone fed
 * by every app's playback except this process tree's (the audio service
 * plays the call, watched streams, the soundboard and notification sounds),
 * and the renderer records it. The helper and everything it made in
 * PipeWire end with the share, with Meza, or with the helper itself.
 */

/** Exit codes of meza-share-audio. */
const EXIT_NAMES: Record<number, string> = {
  1: 'a PipeWire error',
  2: 'no PipeWire',
  3: 'PipeWire not playing the desktop audio',
  64: 'bad arguments',
  127: 'missing libpipewire',
};

const PROBE_TIMEOUT_MS = 3000;
const READY_TIMEOUT_MS = 5000;
const STOP_GRACE_MS = 1000;

export type StartResult = { label: string } | { error: string };

/** "ready <label>" from the helper's stdout, or null. */
export function parseReady(line: string): string | null {
  const m = /^ready (.+)$/.exec(line.trim());
  return m ? m[1] : null;
}

export function describeExit(
  code: number | null,
  signal: NodeJS.Signals | null,
): string {
  if (signal) return `killed by ${signal}`;
  if (code === null) return 'ended';
  return EXIT_NAMES[code] ?? `exit code ${code}`;
}

type Spawn = (file: string, args: readonly string[]) => ChildProcess;

const defaultSpawn: Spawn = (file, args) =>
  spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'] });

export class ShareAudioHelper {
  private probed: Promise<boolean> | null = null;
  private child: ChildProcess | null = null;
  private onEnded: ((why: string) => void) | null = null;

  constructor(
    private readonly file: string,
    /** The process whose tree is left out: this one. */
    private readonly excludePid: number = process.pid,
    private readonly run: Spawn = defaultSpawn,
    private readonly log: (line: string) => void = (line) =>
      console.info(`[share-audio] ${line}`),
  ) {}

  /**
   * Whether shares can use the helper: it runs, and PipeWire plays the
   * desktop's audio. Asked once per run of the app.
   */
  available(): Promise<boolean> {
    this.probed ??= new Promise<boolean>((resolve) => {
      let child: ChildProcess;
      try {
        child = this.run(this.file, ['--probe']);
      } catch (err) {
        this.log(`probe could not start: ${String(err)}`);
        resolve(false);
        return;
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
      }, PROBE_TIMEOUT_MS);
      child.stdin?.end();
      child.stdout?.resume();
      child.stderr?.resume();
      child.on('error', (err) => {
        clearTimeout(timer);
        this.log(`probe could not start: ${err.message}`);
        resolve(false);
      });
      child.on('exit', (code, signal) => {
        clearTimeout(timer);
        if (code !== 0) {
          this.log(
            `not available (${describeExit(code, signal)}); shares use system audio with the call`,
          );
        }
        resolve(code === 0);
      });
    });
    return this.probed;
  }

  /**
   * Start the virtual microphone for a share, ending any earlier one.
   * Resolves with the label the renderer records it by. `onEnded` is called
   * if it ends before stop().
   */
  start(onEnded: (why: string) => void): Promise<StartResult> {
    this.stop();
    let child: ChildProcess;
    try {
      child = this.run(this.file, ['--exclude-tree', String(this.excludePid)]);
    } catch (err) {
      return Promise.resolve({ error: String(err) });
    }
    this.child = child;
    this.onEnded = onEnded;
    child.stdin?.on('error', () => {}); // written to only by closing it
    if (child.stderr) {
      createInterface({ input: child.stderr }).on('line', (line) =>
        this.log(line),
      );
    }

    return new Promise<StartResult>((resolve) => {
      let settled = false;
      const settle = (result: StartResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        settle({ error: 'not ready in time' });
        if (this.child === child) this.stop();
      }, READY_TIMEOUT_MS);

      if (child.stdout) {
        createInterface({ input: child.stdout }).on('line', (line) => {
          const label = parseReady(line);
          if (label && this.child === child) settle({ label });
        });
      }
      child.on('error', (err) => {
        settle({ error: err.message });
        this.lost(child, err.message);
      });
      child.on('exit', (code, signal) => {
        const why = describeExit(code, signal);
        settle({ error: why });
        this.lost(child, why);
      });
    });
  }

  /** End the share's microphone; PipeWire removes what it made. */
  stop(): void {
    const child = this.child;
    this.child = null;
    this.onEnded = null;
    if (!child) return;
    // Closing stdin ends it; kill in case it hangs. One that never started
    // has no pid, and signalling pid 0 would hit this process's group.
    child.stdin?.end();
    if (child.pid === undefined) return;
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }, STOP_GRACE_MS);
    child.once('exit', () => clearTimeout(timer));
  }

  private lost(child: ChildProcess, why: string): void {
    if (child !== this.child) return; // stopped, or already reported
    this.log(`ended during a share: ${why}`);
    const { onEnded } = this;
    this.child = null;
    this.onEnded = null;
    onEnded?.(why);
  }
}
