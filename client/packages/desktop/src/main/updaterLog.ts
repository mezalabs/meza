// Updater and log file helpers kept free of `electron` imports so Vitest (node)
// can load them.

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

const RELEASES_URL = 'https://github.com/mezalabs/meza/releases';

/** The GitHub release page for a desktop version, or the release list. */
export function releaseUrl(version?: string): string {
  return version && /^\d+\.\d+\.\d+$/.test(version)
    ? `${RELEASES_URL}/tag/desktop-v${version}`
    : RELEASES_URL;
}

export interface UpdaterLogger {
  info(message?: unknown): void;
  warn(message?: unknown): void;
  error(message?: unknown): void;
  debug(message: string): void;
}

/** Message plus stack (and code, when set) of anything thrown. */
export function describeError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    const head = code ? `[${String(code)}] ` : '';
    return head + (err.stack ?? `${err.name}: ${err.message}`);
  }
  return String(err);
}

function format(value: unknown): string {
  if (value instanceof Error) return describeError(value);
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Logger that appends to `file` (and mirrors to the console, marked `tag`).
 * When the file passes `maxBytes` it moves to `<file>.old`, so at most two
 * files of that size exist. Logging never throws.
 */
export function createFileLogger(
  file: string,
  { tag = 'updater', maxBytes = 1024 * 1024 } = {},
): UpdaterLogger {
  let ready = false;

  function write(level: string, message: unknown): void {
    const line = `${new Date().toISOString()} [${level}] ${format(message)}\n`;
    if (level === 'error') console.error(`[${tag}] ${line.trimEnd()}`);
    else console.log(`[${tag}] ${line.trimEnd()}`);
    try {
      if (!ready) {
        mkdirSync(dirname(file), { recursive: true });
        ready = true;
      }
      try {
        if (statSync(file).size > maxBytes) renameSync(file, `${file}.old`);
      } catch {
        // No file yet.
      }
      appendFileSync(file, line);
    } catch {
      // A full disk or locked file must not break updating.
    }
  }

  return {
    info: (m) => write('info', m),
    warn: (m) => write('warn', m),
    error: (m) => write('error', m),
    debug: (m) => write('debug', m),
  };
}
