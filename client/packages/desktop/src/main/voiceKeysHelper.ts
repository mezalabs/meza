import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { CharKey, KeySource } from './voiceHotkeys.js';

type Child = ChildProcessWithoutNullStreams;
type OnKey = (vk: number, down: boolean) => void;

/**
 * Keys from meza-voice-keys.exe (native/voice-keys.c, which documents the
 * protocol). The helper runs from the first thing asked of it until stop(). It
 * is not restarted when it dies; the next start() tries again.
 */
export class VoiceKeysHelper implements KeySource {
  private child: Child | null = null;
  private onKey: OnKey | null = null;
  private onLost: (() => void) | null = null;
  /** Lookups under way. The helper answers them in order. */
  private lookups: Array<(key: CharKey | null) => void> = [];

  constructor(
    private readonly file: string,
    private readonly args: readonly string[] = [],
  ) {}

  start(watch: readonly number[], onKey: OnKey, onLost: () => void): void {
    this.onKey = onKey;
    this.onLost = onLost;
    this.run().stdin.write(`watch ${watch.join(' ')}\n`);
  }

  stop(): void {
    const child = this.child;
    this.forget();
    // Closing its stdin ends it; kill in case it hangs. Not one that never
    // started: before its spawn error is reported it has no pid, and Node
    // then signals pid 0, which is this process's own group.
    child?.stdin.end();
    if (child?.pid !== undefined) child.kill();
  }

  charToKey(char: string): Promise<CharKey | null> {
    // One UTF-16 unit is all Windows can look up.
    if (char.length !== 1) return Promise.resolve(null);
    const child = this.run();
    // No timeout: an antivirus scan can hold up the first start for seconds,
    // and a helper that dies or is stopped answers null.
    return new Promise((resolve) => {
      this.lookups.push(resolve);
      child.stdin.write(`char ${char.charCodeAt(0)}\n`);
    });
  }

  private run(): Child {
    if (this.child) return this.child;
    const child = spawn(this.file, this.args, {
      stdio: 'pipe',
      windowsHide: true,
    });
    this.child = child;
    child.on('error', (err) => this.lost(child, err.message));
    child.on('exit', (code, signal) =>
      this.lost(child, `exited with ${code ?? signal}`),
    );
    // Writing to a helper that just died; its exit is handled above.
    child.stdin.on('error', () => {});
    child.stderr.resume();
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (child === this.child) this.onLine(line);
    });
    return child;
  }

  private onLine(line: string): void {
    const [event, ...rest] = line.split(' ');
    const [a, vk, modifiers, decimal] = rest.map(Number);
    if (event === 'down' || event === 'up') {
      this.onKey?.(a, event === 'down');
    } else if (event === 'char') {
      this.lookups.shift()?.({ vk, modifiers, decimal: decimal === 1 });
    }
  }

  private lost(child: Child, why: string): void {
    if (child !== this.child) return; // stopped, or already reported
    console.error(
      `[voice-hotkeys] helper ${why}; voice keybinds work only while Meza has focus`,
    );
    const { onLost } = this;
    this.forget();
    onLost?.();
  }

  private forget(): void {
    this.child = null;
    this.onKey = null;
    this.onLost = null;
    for (const answer of this.lookups.splice(0)) answer(null);
  }
}
