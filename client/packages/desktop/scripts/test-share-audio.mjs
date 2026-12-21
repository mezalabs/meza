#!/usr/bin/env node
// Tests meza-share-audio against a private PipeWire and session manager started
// here, in a temporary XDG_RUNTIME_DIR: the computer's own audio is never
// touched. WirePlumber runs with no device monitors, saving its state in the
// temporary directory, where the test checks the helper left nothing.
//
// Usage: scripts/test-share-audio.mjs [helper]
//   helper defaults to native/out/meza-share-audio-asan
//   (scripts/build-share-audio.mjs --sanitize).
// Needs pipewire, wireplumber, pw-cat and pw-dump.

import { execFileSync, spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const helper = path.resolve(
  process.argv[2] ??
    path.join(import.meta.dirname, '../native/out/meza-share-audio-asan'),
);
const DESCRIPTION = 'Meza screen share audio';

const root = mkdtempSync(path.join(tmpdir(), 'meza-share-audio-test-'));
const runtime = path.join(root, 'run');
mkdirSync(runtime, { mode: 0o700 });
const env = {
  ...process.env,
  XDG_RUNTIME_DIR: runtime,
  XDG_CONFIG_HOME: path.join(root, 'config'),
  XDG_STATE_HOME: path.join(root, 'state'),
  XDG_DATA_HOME: path.join(root, 'data'),
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent',
  PIPEWIRE_REMOTE: '',
  ASAN_OPTIONS: 'detect_leaks=1:abort_on_error=0:exitcode=99',
  UBSAN_OPTIONS: 'print_stacktrace=1:halt_on_error=1:exitcode=98',
  LSAN_OPTIONS: `suppressions=${path.join(root, 'lsan.supp')}`,
};
delete env.PIPEWIRE_REMOTE;
delete env.PULSE_SERVER;

// libpipewire keeps a few process-wide allocations (its plugin loader and
// i18n) until exit, by design; anything of the helper's own still counts.
writeFileSync(
  path.join(root, 'lsan.supp'),
  ['leak:libpipewire-0.3.so', 'leak:libspa-', 'leak:libdbus'].join('\n'),
);

const pwConf = path.join(root, 'pipewire.conf');
writeFileSync(
  pwConf,
  `context.properties = { support.dbus = false core.daemon = true core.name = pipewire-0 }
context.spa-libs = {
  audio.convert.* = audioconvert/libspa-audioconvert
  support.*       = support/libspa-support
}
context.modules = [
  { name = libpipewire-module-protocol-native }
  { name = libpipewire-module-access }
  { name = libpipewire-module-profiler }
  { name = libpipewire-module-metadata }
  { name = libpipewire-module-spa-node-factory }
  { name = libpipewire-module-client-node }
  { name = libpipewire-module-client-device }
  { name = libpipewire-module-adapter }
  { name = libpipewire-module-link-factory }
  { name = libpipewire-module-session-manager }
]
context.objects = [
  { factory = adapter args = {
      factory.name = support.null-audio-sink node.name = test-speakers
      node.description = "Test speakers" media.class = Audio/Sink
      audio.position = [ FL FR ] node.driver = true object.linger = true } }
  { factory = adapter args = {
      factory.name = support.null-audio-sink node.name = test-mic
      node.description = "Test microphone" media.class = Audio/Source/Virtual
      audio.position = [ FL FR ] priority.session = 1000 object.linger = true } }
]
`,
);
const wpConfDir = path.join(
  env.XDG_CONFIG_HOME,
  'wireplumber/wireplumber.conf.d',
);
mkdirSync(wpConfDir, { recursive: true });
writeFileSync(
  path.join(wpConfDir, 'test.conf'),
  `wireplumber.profiles = {
  test = {
    inherits = [ policy ]
    support.dbus = disabled
    support.reserve-device = disabled
  }
}
`,
);

// The session manager: WirePlumber 0.5 by default, with a profile that
// leaves the computer's sound devices and saved state alone. For older
// distributions (Ubuntu 22.04, in a container) MEZA_TEST_SESSION_MANAGER=
// pipewire-media-session, which can't be told to leave devices alone, so it
// runs only where MEZA_TEST_DISPOSABLE_MACHINE=1 says nothing would be hurt.
const sessionManager = process.env.MEZA_TEST_SESSION_MANAGER ?? 'wireplumber';
if (
  sessionManager !== 'wireplumber' &&
  !process.env.MEZA_TEST_DISPOSABLE_MACHINE
) {
  console.log(
    `not run: ${sessionManager} would touch this computer's audio; set MEZA_TEST_DISPOSABLE_MACHINE=1 on a throwaway machine`,
  );
  process.exit(0);
}

const started = [];
let daemonUp = false;
function start(cmd, args, opts = {}) {
  // MEZA_TEST_VERBOSE=1 shows what the daemons and test apps say.
  const stdio = process.env.MEZA_TEST_VERBOSE
    ? ['ignore', 'inherit', 'inherit']
    : 'ignore';
  const child = spawn(cmd, args, { env, stdio, ...opts });
  started.push(child);
  return child;
}

function dump() {
  return JSON.parse(execFileSync('pw-dump', { env }).toString());
}

function graph() {
  const objects = dump();
  const nodes = objects.filter((o) => o.type === 'PipeWire:Interface:Node');
  const links = objects.filter((o) => o.type === 'PipeWire:Interface:Link');
  const mic = nodes.find((n) =>
    n.info?.props?.['node.description']?.startsWith(DESCRIPTION),
  );
  return { nodes, links, mic, objects };
}

/** Ids of the nodes linked into the microphone. */
function linkedInto(g, micId) {
  return new Set(
    g.links
      .filter((l) => l.info['input-node-id'] === micId)
      .map((l) => l.info['output-node-id']),
  );
}

/** The pids of the test's apps, by name. */
const appPids = new Map();

/** The playback node of the app named so, found by its client's pid. */
function nodeOfMediaName(g, name) {
  const pid = appPids.get(name);
  if (!pid) return undefined;
  const clients = new Set(
    g.objects
      .filter(
        (o) =>
          o.type === 'PipeWire:Interface:Client' &&
          Number(o.info?.props?.['application.process.id']) === pid,
      )
      .map((o) => o.id),
  );
  return g.nodes.find(
    (n) =>
      n.info?.props?.['media.class'] === 'Stream/Output/Audio' &&
      clients.has(Number(n.info.props['client.id'])),
  );
}

async function until(what, check, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

/** A WAV of silence, long enough for the whole run. */
const silences = new Map();

/**
 * A long silent WAV file, written once: rewriting it would cut short a pw-cat
 * already reading it.
 */
function silence(channels) {
  const file = path.join(root, `silence-${channels}.wav`);
  if (silences.has(channels)) return file;
  silences.set(channels, file);
  const rate = 8000;
  const seconds = 300;
  const data = rate * seconds * channels * 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data, 40);
  writeFileSync(`${file}.tmp`, Buffer.concat([header, Buffer.alloc(data)]));
  renameSync(`${file}.tmp`, file);
  return file;
}

/** A stream playing silence, as an app would; under `parent` if given. */
function play(name, { channels = 2, parent } = {}) {
  const file = silence(channels);
  if (!parent) {
    const child = start('pw-cat', ['-p', file]);
    appPids.set(name, child.pid);
    return child;
  }
  // A stand-in for Meza: a shell whose children are its "audio service".
  parent.spawnChild(file).then((pid) => appPids.set(name, pid));
  return null;
}

/** A stand-in for Meza's main process: a shell that starts pw-cat children. */
function fakeMeza() {
  const sh = start('sh', ['-c', 'while read -r line; do eval "$line" & done'], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  let n = 0;
  return {
    pid: sh.pid,
    sh,
    /** Resolves with the child's pid. */
    async spawnChild(file) {
      const pidFile = path.join(root, `child-${n++}.pid`);
      sh.stdin.write(
        `exec pw-cat -p '${file}' >/dev/null 2>&1 & echo $! > ${pidFile}.tmp && mv ${pidFile}.tmp ${pidFile}; wait\n`,
      );
      return until('the child to start', () => {
        try {
          return Number(readFileSync(pidFile, 'utf8'));
        } catch {
          return 0;
        }
      });
    },
  };
}

/** Run the helper; resolves with its handle once "ready" is printed. */
function runHelper(args, opts = {}) {
  const child = spawn(helper, args, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...opts,
  });
  started.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => {
    stdout += c;
  });
  child.stderr.on('data', (c) => {
    stderr += c;
  });
  const exited = new Promise((resolve) =>
    child.on('exit', (code, signal) => resolve({ code, signal })),
  );
  return {
    child,
    exited,
    out: () => stdout,
    err: () => stderr,
    ready: () =>
      until('the helper to be ready', () => /^ready (.*)$/m.exec(stdout)?.[1]),
  };
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

/** The graph minus the helper's objects must equal `before`. */
function assertClean(before, label) {
  const ids = (objs) =>
    objs
      .filter((o) => /Node|Link|Port/.test(o.type))
      .map((o) => o.id)
      .sort((a, b) => a - b);
  const g = graph();
  assert(!g.mic, `${label}: the microphone is still there`);
  const extra = ids(g.objects).filter((id) => !ids(before).includes(id));
  // Apps started since `before` add their own nodes, ports and links to the
  // speakers; anything joined to a helper node would show as a link to a
  // node that doesn't exist, which PipeWire never keeps.
  const stray = g.links.filter(
    (l) => !g.nodes.some((n) => n.id === l.info['input-node-id']),
  );
  assert(
    stray.length === 0,
    `${label}: links left behind: ${JSON.stringify(stray)}`,
  );
  return extra;
}

function assertSanitizerClean(h, label) {
  const err = h.err();
  assert(
    !/ERROR: (Address|Leak)Sanitizer|runtime error:/.test(err),
    `${label}: sanitizer report:\n${err}`,
  );
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    await settle();
    results.push([name, 'pass']);
    console.log(`pass  ${name}`);
  } catch (err) {
    results.push([name, 'FAIL']);
    console.log(`FAIL  ${name}\n      ${err.stack ?? err}`);
    await settle().catch(() => {});
  }
}

/** End helpers a test left running, so the next starts from a clean graph. */
async function settle() {
  for (const c of started) {
    if (
      c.spawnfile === helper &&
      c.exitCode === null &&
      c.signalCode === null
    ) {
      c.kill('SIGKILL');
    }
  }
  if (daemonUp) await until('no microphone left', () => !graph().mic);
}

async function main() {
  // ---- No PipeWire: before the daemon starts ----
  await test('no PipeWire: probe and run exit 2', async () => {
    const probe = runHelper(['--probe']);
    const p = await probe.exited;
    assert(p.code === 2, `probe exited ${p.code}`);
    const run = runHelper(['--exclude-tree', String(process.pid)]);
    const r = await run.exited;
    assert(r.code === 2, `run exited ${r.code}`);
    assert(run.out() === '', 'printed something');
    assertSanitizerClean(run, 'no PipeWire');
  });

  start('pipewire', ['-c', pwConf]);
  await until('PipeWire', () => {
    try {
      return graph().nodes.length > 0;
    } catch {
      return false;
    }
  });
  start(sessionManager, sessionManager === 'wireplumber' ? ['-p', 'test'] : []);
  await until('the session manager to give the speakers ports', () =>
    graph().objects.some(
      (o) =>
        o.type === 'PipeWire:Interface:Port' && o.info?.direction === 'input',
    ),
  );
  daemonUp = true;
  const pristine = graph().objects;

  await test('probe: PipeWire with an audio sink exits 0', async () => {
    const p = await runHelper(['--probe']).exited;
    assert(p.code === 0, `probe exited ${p.code}`);
  });

  const meza = fakeMeza();
  play('meza-call', { parent: meza });
  play('other-app');
  play('mono-app', { channels: 1 });
  await until(
    'the streams',
    () => {
      const g = graph();
      return ['meza-call', 'other-app', 'mono-app'].every((n) =>
        nodeOfMediaName(g, n),
      );
    },
    15000,
  );

  await test('links other apps, not Meza; stdin closing ends it cleanly', async () => {
    const h = runHelper(['--exclude-tree', String(meza.pid)]);
    const description = await h.ready();
    assert(description === DESCRIPTION, `described as ${description}`);
    // Wait for everything read below: all three streams, and the two apps
    // linked (the mono one on both sides).
    const g = await until('links', () => {
      const g = graph();
      if (!g.mic) return null;
      const [meza, other, mono] = ['meza-call', 'other-app', 'mono-app'].map(
        (n) => nodeOfMediaName(g, n),
      );
      if (!meza || !other || !mono) return null;
      const linked = linkedInto(g, g.mic.id);
      const monoLinks = g.links.filter(
        (l) =>
          l.info['output-node-id'] === mono.id &&
          l.info['input-node-id'] === g.mic.id,
      );
      return linked.has(other.id) && monoLinks.length >= 2 ? g : null;
    });
    const linked = linkedInto(g, g.mic.id);
    assert(
      linked.has(nodeOfMediaName(g, 'other-app').id),
      'other app not linked',
    );
    assert(
      linked.has(nodeOfMediaName(g, 'mono-app').id),
      'mono app not linked',
    );
    assert(
      !linked.has(nodeOfMediaName(g, 'meza-call').id),
      "Meza's stream linked",
    );
    // Mono goes to both sides of the microphone.
    const monoLinks = g.links.filter(
      (l) =>
        l.info['output-node-id'] === nodeOfMediaName(g, 'mono-app').id &&
        l.info['input-node-id'] === g.mic.id,
    );
    assert(monoLinks.length === 2, `mono app has ${monoLinks.length} links`);
    // Not the default microphone while there is a real one.
    const meta = g.objects.find(
      (o) =>
        o.type === 'PipeWire:Interface:Metadata' &&
        o.props?.['metadata.name'] === 'default',
    );
    const defaultSource = meta?.metadata?.find(
      (m) => m.key === 'default.audio.source',
    );
    assert(
      !JSON.stringify(defaultSource ?? '').includes('meza-screen-share-audio'),
      `became the default source: ${JSON.stringify(defaultSource)}`,
    );
    h.child.stdin.end();
    const e = await h.exited;
    assert(e.code === 0, `exited ${e.code ?? e.signal}`);
    assertClean(pristine, 'after stdin closed');
    assertSanitizerClean(h, 'stdin');
  });

  await test("an app's filter there before the share is not linked", async () => {
    // A playback stream with an input port, like an effect an app puts on
    // other streams, could replay Meza's sound. Its ports reach the helper
    // before its properties, as with every stream there before a share.
    const bin = path.join(root, 'test-filter');
    const pkg = execFileSync('pkg-config', [
      '--cflags',
      '--libs',
      'libpipewire-0.3',
    ])
      .toString()
      .trim()
      .split(/\s+/);
    execFileSync('gcc', [
      '-std=c11',
      '-Wall',
      '-Werror',
      '-o',
      bin,
      path.join(import.meta.dirname, 'share-audio-test-filter.c'),
      ...pkg,
    ]);
    const filter = start(bin, []);
    appPids.set('filter', filter.pid);
    try {
      const portsOf = (g, node) =>
        g.objects.filter(
          (o) =>
            o.type === 'PipeWire:Interface:Port' &&
            o.info?.props?.['node.id'] === node.id,
        );
      await until('the filter', () => {
        const g = graph();
        const node = nodeOfMediaName(g, 'filter');
        if (!node) return false;
        const dirs = portsOf(g, node).map((p) => p.info.direction);
        return dirs.includes('input') && dirs.includes('output');
      });
      const h = runHelper(['--exclude-tree', String(meza.pid)]);
      await h.ready();
      // Once a later app is linked, the helper has decided on the filter.
      const g = await until('the other app linked', () => {
        const g = graph();
        const other = nodeOfMediaName(g, 'other-app');
        return g.mic && other && linkedInto(g, g.mic.id).has(other.id)
          ? g
          : null;
      });
      await sleep(300);
      const later = graph();
      for (const snapshot of [g, later]) {
        assert(
          !linkedInto(snapshot, snapshot.mic.id).has(
            nodeOfMediaName(snapshot, 'filter').id,
          ),
          'the filter is linked',
        );
      }
      assert(/a filter/.test(h.err()), `not reported as a filter: ${h.err()}`);
      h.child.stdin.end();
      const e = await h.exited;
      assert(e.code === 0, `exited ${e.code ?? e.signal}`);
      assertSanitizerClean(h, 'filter');
    } finally {
      filter.kill('SIGKILL');
      appPids.delete('filter');
    }
  });

  await test('an app that starts mid-share is linked; one that stops is unlinked', async () => {
    const h = runHelper(['--exclude-tree', String(meza.pid)]);
    await h.ready();
    const late = play('late-app');
    const g = await until('the late app linked', () => {
      const g = graph();
      const n = nodeOfMediaName(g, 'late-app');
      return n && g.mic && linkedInto(g, g.mic.id).has(n.id) ? g : null;
    });
    const lateId = nodeOfMediaName(g, 'late-app').id;
    late.kill('SIGKILL');
    await until(
      'the late app gone',
      () => !nodeOfMediaName(graph(), 'late-app'),
    );
    const after = graph();
    assert(!linkedInto(after, after.mic.id).has(lateId), 'still linked');
    assert(h.child.exitCode === null, 'helper ended when an app stopped');
    h.child.stdin.end();
    await h.exited;
    assertSanitizerClean(h, 'mid-share');
  });

  await test("Meza's audio service restarting mid-share is not linked", async () => {
    const h = runHelper(['--exclude-tree', String(meza.pid)]);
    await h.ready();
    // A second "audio service" under Meza, as after a restart.
    play('meza-restarted', { parent: meza });
    await until('the restarted stream', () =>
      nodeOfMediaName(graph(), 'meza-restarted'),
    );
    await sleep(500);
    const g = graph();
    assert(
      !linkedInto(g, g.mic.id).has(nodeOfMediaName(g, 'meza-restarted').id),
      "restarted audio service's stream linked",
    );
    h.child.stdin.end();
    await h.exited;
    assertSanitizerClean(h, 'restart');
  });

  await test('killed with SIGKILL: nothing left behind', async () => {
    const h = runHelper(['--exclude-tree', String(meza.pid)]);
    await h.ready();
    await until('links', () => {
      const g = graph();
      return g.mic && linkedInto(g, g.mic.id).size > 0;
    });
    h.child.kill('SIGKILL');
    await h.exited;
    await until('PipeWire to clean up', () => !graph().mic);
    assertClean(pristine, 'after SIGKILL');
  });

  await test('Meza quitting (its parent killed) ends it, stdin still open', async () => {
    // The helper's parent is a shell; its stdin is a FIFO this test holds, so
    // only the parent's death can end it.
    const fifo = path.join(root, 'stdin.fifo');
    execFileSync('mkfifo', [fifo]);
    const parent = start(
      'sh',
      [
        '-c',
        `"$0" --exclude-tree "$1" < "${fifo}" & wait`,
        helper,
        String(meza.pid),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    parent.stdout.on('data', (c) => {
      out += c;
    });
    const holder = start('sh', ['-c', `exec 3>"${fifo}"; sleep 30`]);
    await until('ready', () => out.includes('ready '));
    parent.kill('SIGKILL');
    await until('the helper to end with its parent', () => !graph().mic);
    holder.kill();
    assertClean(pristine, 'after the parent died');
  });

  await test('two shares one after the other', async () => {
    for (const round of [1, 2]) {
      const h = runHelper(['--exclude-tree', String(meza.pid)]);
      const d = await h.ready();
      assert(d === DESCRIPTION, `round ${round}: described as ${d}`);
      await until(`round ${round} links`, () => {
        const g = graph();
        return (
          g.mic &&
          linkedInto(g, g.mic.id).has(nodeOfMediaName(g, 'other-app').id)
        );
      });
      h.child.stdin.end();
      const e = await h.exited;
      assert(e.code === 0, `round ${round} exited ${e.code ?? e.signal}`);
      assertSanitizerClean(h, `round ${round}`);
    }
    assertClean(pristine, 'after two shares');
  });

  await test('two at once get different descriptions', async () => {
    const a = runHelper(['--exclude-tree', String(meza.pid)]);
    assert((await a.ready()) === DESCRIPTION, 'first');
    const b = runHelper(['--exclude-tree', String(meza.pid)]);
    assert((await b.ready()) === `${DESCRIPTION} (2)`, 'second');
    a.child.stdin.end();
    b.child.stdin.end();
    await Promise.all([a.exited, b.exited]);
  });

  await test('SIGTERM ends it cleanly', async () => {
    const h = runHelper(['--exclude-tree', String(meza.pid)]);
    await h.ready();
    h.child.kill('SIGTERM');
    const e = await h.exited;
    assert(e.code === 0, `exited ${e.code ?? e.signal}`);
    assertSanitizerClean(h, 'SIGTERM');
    assertClean(pristine, 'after SIGTERM');
  });

  await test('PipeWire going away ends it with an error', async () => {
    const h = runHelper(['--exclude-tree', String(meza.pid)]);
    await h.ready();
    daemonUp = false;
    for (const c of started) {
      if (c.spawnfile === 'wireplumber' || c.spawnfile === 'pipewire') c.kill();
    }
    const e = await h.exited;
    assert(e.code === 1, `exited ${e.code ?? e.signal}`);
    assertSanitizerClean(h, 'PipeWire gone');
  });

  await test('the session manager remembers nothing of the microphone', async () => {
    const dir = path.join(env.XDG_STATE_HOME, 'wireplumber');
    let saved = '';
    try {
      for (const f of readdirSync(dir))
        saved += readFileSync(path.join(dir, f), 'utf8');
    } catch {}
    // It does save the test apps', so it was saving.
    assert(
      sessionManager !== 'wireplumber' || saved.includes('pw-cat'),
      `WirePlumber saved nothing at all in ${dir}`,
    );
    assert(
      !saved.includes('meza-screen-share-audio'),
      `saved in WirePlumber's state:\n${saved}`,
    );
  });

  await test('bad arguments exit 64', async () => {
    for (const args of [
      [],
      ['--exclude-tree'],
      ['--exclude-tree', 'x'],
      ['--exclude-tree', '1'],
    ]) {
      const e = await runHelper(args).exited;
      assert(e.code === 64, `${args.join(' ')} exited ${e.code}`);
    }
  });
}

try {
  await main();
} finally {
  for (const c of started.reverse()) {
    if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  }
  await sleep(200);
  rmSync(root, { recursive: true, force: true });
}
const failed = results.filter(([, r]) => r !== 'pass');
console.log(`${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
