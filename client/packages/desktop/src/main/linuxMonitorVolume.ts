import { execFile } from 'node:child_process';

/**
 * Linux system audio is the default output's PulseAudio monitor source
 * (PipeWire serves it through pipewire-pulse). Meza used to capture it
 * with Chromium's voice processing on, whose auto gain turns the capturing
 * source's own volume down, to about 8% (-66 dB) within a share. PulseAudio and WirePlumber remember that volume, so later shares
 * stay silent even without the processing. A monitor is a copy of what
 * plays, not something people turn down, so put it back to 100% before
 * sharing audio.
 */

const MONITOR = '@DEFAULT_MONITOR@';
const TIMEOUT_MS = 2000;

/** The channel percentages in `pactl get-source-volume` output. */
export function parseVolumePercents(output: string): number[] {
  return [...output.matchAll(/(\d+)%/g)].map((m) => Number(m[1]));
}

/** Whether any channel is below 100%, i.e. the monitor needs restoring. */
export function isMonitorTurnedDown(percents: readonly number[]): boolean {
  return percents.some((p) => p < 100);
}

function pactl(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'pactl',
      args,
      { timeout: TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C' } },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
}

/**
 * On Linux, raise the default monitor source to 100% if it is below; a
 * no-op elsewhere. Never throws: without pactl (or a PulseAudio-compatible
 * server) there is nothing to do, and the share goes ahead either way.
 */
export async function restoreMonitorVolume(): Promise<void> {
  if (process.platform !== 'linux') return;
  try {
    const percents = parseVolumePercents(
      await pactl(['get-source-volume', MONITOR]),
    );
    if (!isMonitorTurnedDown(percents)) return;
    await pactl(['set-source-volume', MONITOR, '100%']);
    console.info(
      `[screen-share] raised the default output monitor from ${percents.join('/')}% to 100%`,
    );
  } catch (err) {
    console.warn(
      '[screen-share] could not check the output monitor volume:',
      err,
    );
  }
}
