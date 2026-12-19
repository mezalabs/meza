import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileLogger, describeError, releaseUrl } from './updaterLog.js';

describe('releaseUrl', () => {
  it('links the desktop tag for a known version', () => {
    expect(releaseUrl('0.4.5')).toBe(
      'https://github.com/mezalabs/meza/releases/tag/desktop-v0.4.5',
    );
  });

  it('falls back to the release list', () => {
    expect(releaseUrl()).toBe('https://github.com/mezalabs/meza/releases');
    expect(releaseUrl('')).toBe('https://github.com/mezalabs/meza/releases');
    expect(releaseUrl('0.4.5/../../x')).toBe(
      'https://github.com/mezalabs/meza/releases',
    );
  });
});

describe('describeError', () => {
  it('keeps the code and stack', () => {
    const err = Object.assign(new Error('not signed'), {
      code: 'ERR_UPDATER_INVALID_SIGNATURE',
    });
    const text = describeError(err);
    expect(text).toMatch(
      /^\[ERR_UPDATER_INVALID_SIGNATURE\] Error: not signed/,
    );
    expect(text).toContain('updaterLog.test.ts');
  });

  it('stringifies non-errors', () => {
    expect(describeError('boom')).toBe('boom');
  });
});

describe('createFileLogger', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'updater-log-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates the directory and appends levelled lines', () => {
    const file = join(dir, 'logs', 'updater.log');
    const log = createFileLogger(file);
    log.info('Checking for update');
    log.error(new Error('sha512 checksum mismatch'));
    const text = readFileSync(file, 'utf8');
    expect(text).toMatch(/\[info\] Checking for update\n/);
    expect(text).toMatch(/\[error\] Error: sha512 checksum mismatch/);
  });

  it('rotates to .old past the size cap', () => {
    const file = join(dir, 'updater.log');
    const log = createFileLogger(file, { maxBytes: 100 });
    log.info('x'.repeat(200));
    log.info('after rotation');
    expect(existsSync(`${file}.old`)).toBe(true);
    expect(readFileSync(file, 'utf8')).toMatch(/after rotation/);
    expect(readFileSync(file, 'utf8')).not.toMatch(/xxxx/);
  });

  it('never throws when the path is unwritable', () => {
    const log = createFileLogger(join(dir, 'file-not-dir'));
    log.info('first');
    const blocked = createFileLogger(join(dir, 'file-not-dir', 'nested.log'));
    expect(() => blocked.error('still fine')).not.toThrow();
  });
});
