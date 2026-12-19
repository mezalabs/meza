// node --test scripts/release-tests/content-key.test.mjs   (task test:release)
//
// Outside scripts/release because that directory is part of the content key:
// a test edit there would invalidate every prebuild.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gitFreeEnv } from '../policy/lib.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'release', 'content-key.sh');
const CHECKOUT = new Date('2026-01-01T00:00:00Z');

// A committed repository whose files and index all carry one mtime, as after
// a checkout that took less than a second.
function checkout(t, product) {
  const dir = mkdtempSync(join(tmpdir(), 'content-key-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: dir, env: gitFreeEnv(), encoding: 'utf8' }).trim();
  const path = `client/packages/${product}/package.json`;
  const write = (version) => {
    writeFileSync(join(dir, path), `{"version": "${version}"}\n`);
    utimesSync(join(dir, path), CHECKOUT, CHECKOUT);
  };
  run('git', 'init', '-q');
  run('git', 'config', 'user.name', 'test');
  run('git', 'config', 'user.email', 'test@example.invalid');
  // utimes can't set ctime, so keep git from telling the edit apart by it.
  run('git', 'config', 'core.trustctime', 'false');
  mkdirSync(join(dir, dirname(path)), { recursive: true });
  write('0.4.17');
  run('git', 'add', '-A');
  run('git', 'commit', '-qm', 'fixture');
  const index = join(dir, '.git/index');
  utimesSync(index, CHECKOUT, CHECKOUT);
  return { run, write, index, key: () => run('bash', SCRIPT, product) };
}

for (const product of ['desktop', 'mobile']) {
  test(`${product}: a same-size edit in the checkout's second changes the key`, (t) => {
    const { run, write, index, key } = checkout(t, product);
    const committed = key();
    write('0.4.18');
    const before = readFileSync(index);
    const bumped = key();
    assert.notEqual(bumped, committed);
    assert.deepEqual(readFileSync(index), before, 'the real index is untouched');

    // The release commit, with the same edit committed, has the same key.
    run('git', 'add', '-A');
    run('git', 'commit', '-qm', 'bump');
    assert.equal(key(), bumped);
  });
}
