// node --test scripts/setup-tests/dev-secret.test.mjs   (task test:setup)
//
// The documented setup (cp .env.example .env, then scripts/start.sh) must give
// the auth service a secret it accepts. Runs the real start.sh and doctor.sh
// in a scratch repository, with `go build` stubbed to produce services that
// record the secret they got; the auth stub refuses what server/cmd/auth does.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gitFreeEnv } from '../policy/lib.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVICES = ['gateway', 'auth', 'chat', 'presence', 'media', 'voice', 'notification', 'keys'];
const CUSTOM = 'a-secret-somebody-chose-themselves-0123456789';
// Below the ephemeral range and above every worktree's block (scripts/ports.sh).
const PORT_BASE = 30000 + 100 * Math.floor(Math.random() * 27);

const REFUSED = [
  ...readFileSync(join(ROOT, 'server/cmd/auth/main.go'), 'utf8').matchAll(/cfg\.HMACSecret == "([^"]+)"/g),
].map((m) => m[1]);

const SERVICE_STUB = `#!${process.execPath}
const fs = require('node:fs');
const name = require('node:path').basename(process.argv[1]);
const secret = process.env.MEZA_HMAC_SECRET ?? '';
if (name === 'auth' && (secret.length < 32 || ${JSON.stringify(REFUSED)}.includes(secret))) {
  console.error('auth: MEZA_HMAC_SECRET refused');
  process.exit(1);
}
fs.writeFileSync(process.env.STUB_OUT + '/' + name, secret);
fs.writeFileSync(process.env.STUB_OUT + '/' + name + '.image', process.env.MEZA_IMAGE_PROXY_SECRET ?? '');
require('node:net').createServer().listen(Number(process.env.MEZA_LISTEN_ADDR.slice(1)));
`;

function checkout(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-secret-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const bin = join(dir, 'bin');
  const out = join(dir, 'out');
  for (const d of [bin, out, join(repo, 'scripts'), join(repo, 'server'), join(repo, 'client')]) {
    mkdirSync(d, { recursive: true });
  }
  for (const f of ['start.sh', 'stack-lib.sh', 'ports.sh', 'doctor.sh', 'pg-volume.sh']) {
    copyFileSync(join(ROOT, 'scripts', f), join(repo, 'scripts', f));
  }
  for (const f of ['.env.example', '.gitignore', 'mise.toml', 'server/go.mod', 'client/package.json']) {
    copyFileSync(join(ROOT, f), join(repo, f));
  }
  writeFileSync(join(dir, 'service'), SERVICE_STUB, { mode: 0o755 });
  // go build -o <path> ./cmd/<name>
  writeFileSync(join(bin, 'go'), `#!/bin/sh\n[ "$1" = build ] && cp "${dir}/service" "$3"\nexit 0\n`, { mode: 0o755 });
  // No Docker: doctor must not look at this machine's volumes.
  for (const f of ['pnpm', 'docker']) writeFileSync(join(bin, f), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const env = (extra) => {
    const e = gitFreeEnv();
    for (const k of Object.keys(e)) if (k.startsWith('MEZA_')) delete e[k];
    return {
      ...e,
      PATH: `${bin}:${e.PATH}`,
      PID_DIR: join(dir, 'pids'),
      WORKTREE_ID: 'dev-secret-test',
      COMPOSE_PROJECT: 'meza-dev-secret-test',
      MEZA_PORT_BASE: String(PORT_BASE),
      MEZA_SKIP_SEED: '1',
      STUB_OUT: out,
      ...extra,
    };
  };
  spawnSync('git', ['init', '-q'], { cwd: repo, env: env() });

  return {
    repo,
    keyFile: join(repo, '.keys/hmac_secret'),
    read: (f) => readFileSync(join(repo, f), 'utf8'),
    write: (f, s) => writeFileSync(join(repo, f), s),
    // Starts the stack, stops it once it is up, and returns what each service got.
    async start(extra) {
      rmSync(out, { recursive: true, force: true });
      mkdirSync(out);
      const child = spawn('bash', ['scripts/start.sh'], { cwd: repo, env: env(extra) });
      let log = '';
      let up = false;
      let stopped = false;
      const onData = (d) => {
        log += d;
        // auth never comes up once it has refused: don't sit out the timeout.
        // Once only: a second signal would cut start.sh's cleanup short.
        if (!stopped && /Press Ctrl\+C|auth: MEZA_HMAC_SECRET refused/.test(log)) {
          stopped = true;
          child.kill('SIGTERM');
        }
        up = log.includes('Press Ctrl+C');
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      await new Promise((resolve) => child.on('close', resolve));
      const got = (suffix) =>
        SERVICES.map((s) => (existsSync(join(out, s + suffix)) ? readFileSync(join(out, s + suffix), 'utf8') : null));
      return { up, log, secrets: got(''), imageSecrets: got('.image') };
    },
    doctor(extra) {
      const r = spawnSync('bash', ['scripts/doctor.sh'], { cwd: repo, env: env(extra), encoding: 'utf8' });
      const lines = r.stdout.split('\n');
      const i = lines.findIndex((l) => l.includes('HMAC'));
      return { out: r.stdout + r.stderr, line: lines[i] ?? '', fix: lines[i + 1] ?? '', status: r.status };
    },
  };
}

// Every service of a stack that came up got the same secret.
function shared({ up, log, secrets }) {
  assert.ok(up, `the stack did not start:\n${log}`);
  assert.deepEqual(new Set(secrets).size, 1);
  assert.ok(!log.includes(secrets[0]), 'the secret is in the output');
  return secrets[0];
}

test('the image proxy secret is generated next to it, and kept', async (t) => {
  const c = checkout(t);
  c.write('.env', c.read('.env.example'));
  const first = await c.start();
  const hmac = shared(first);
  const image = shared({ ...first, secrets: first.imageSecrets });
  assert.match(image, /^[0-9a-f]{64}$/);
  assert.notEqual(image, hmac);
  const second = await c.start();
  assert.equal(shared(second), hmac);
  assert.equal(shared({ ...second, secrets: second.imageSecrets }), image);
});

test('the server still refuses known defaults', () => {
  assert.ok(REFUSED.length >= 2);
});

test('.env.example starts, with one random secret that survives restarts', async (t) => {
  const c = checkout(t);
  c.write('.env', c.read('.env.example'));
  const secret = shared(await c.start());
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.equal(shared(await c.start()), secret);
  assert.equal(shared(await c.start({ MEZA_STACK_MODE: 'e2e' })), secret, 'the E2E stack');
  assert.equal(statSync(c.keyFile).mode & 0o777, 0o600);
  assert.equal(c.read('.env'), c.read('.env.example'), '.env is untouched');
  const ignored = spawnSync('git', ['check-ignore', '-q', '.keys/hmac_secret'], { cwd: c.repo, env: gitFreeEnv() });
  assert.equal(ignored.status, 0, 'git ignores it');

  const other = checkout(t);
  assert.notEqual(shared(await other.start()), secret, 'another checkout gets its own');
});

for (const value of REFUSED) {
  test(`an existing .env with the refused default ${value} starts`, async (t) => {
    const c = checkout(t);
    const env = `MEZA_HMAC_SECRET=${value}\n`;
    c.write('.env', env);
    // Task exports .env before it runs start.sh; scripts/e2e-stack.sh alone doesn't.
    const secret = shared(await c.start({ MEZA_HMAC_SECRET: value }));
    assert.ok(!REFUSED.includes(secret));
    assert.equal(shared(await c.start()), secret);
    assert.equal(c.read('.env'), env);
  });
}

test('a secret someone set is used as is, from .env or the environment', async (t) => {
  const c = checkout(t);
  for (const line of [`MEZA_HMAC_SECRET=${CUSTOM}`, `export MEZA_HMAC_SECRET="${CUSTOM}" # mine`]) {
    c.write('.env', `${line}\n`);
    assert.equal(shared(await c.start()), CUSTOM);
    assert.equal(c.read('.env'), `${line}\n`);
  }
  const shell = `${CUSTOM}-shell`;
  assert.equal(shared(await c.start({ MEZA_HMAC_SECRET: shell })), shell);
  assert.ok(!existsSync(c.keyFile), 'nothing is generated');
});

test('a secret that is too short stops the start and is not replaced', async (t) => {
  const c = checkout(t);
  c.write('.env', 'MEZA_HMAC_SECRET=too-short-value\n');
  const { up, log } = await c.start();
  assert.ok(!up);
  assert.match(log, /shorter than 32/);
  assert.ok(!log.includes('too-short-value'));
  assert.ok(!existsSync(c.keyFile));
});

test('doctor catches a missing, refused or short secret', async (t) => {
  const c = checkout(t);
  const failing = [c.read('.env.example'), ...REFUSED.map((v) => `MEZA_HMAC_SECRET=${v}\n`), 'MEZA_HMAC_SECRET=too-short-value\n'];
  for (const env of failing) {
    c.write('.env', env);
    const d = c.doctor();
    assert.match(d.line, /FAIL/, d.out);
    assert.match(d.fix, /→/);
    assert.equal(d.status, 1);
    assert.ok(!d.out.includes('too-short-value'));
    assert.ok(!existsSync(c.keyFile), 'doctor only looks');
  }

  c.write('.env', `MEZA_HMAC_SECRET=${CUSTOM}\n`);
  const set = c.doctor();
  assert.match(set.line, /ok/);
  assert.ok(!set.out.includes(CUSTOM));

  c.write('.env', c.read('.env.example'));
  const secret = shared(await c.start());
  const generated = c.doctor();
  assert.match(generated.line, /ok/);
  assert.ok(!generated.out.includes(secret));
});
