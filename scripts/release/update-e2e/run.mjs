#!/usr/bin/env node
// Drives one installed Meza through a real update, against fake-github.mjs.
//
//   run.mjs --exe <app executable> --log <updater.log> --to <version>
//           --mode install|quit|detect --github-port <n> --app-output <file>
//           [--cdp-port 9339] [-- <extra app args>]
//
// install: the update must download and verify ("ready"), then
//   updates.install(), the "Restart to update" button's call, must close the
//   app, install, and reopen it at <version>. The reopened app's first log
//   line ("Meza <version> on ...") is the proof. What the "updating" box
//   showed meanwhile is reported (GitHub step summary), not required.
// quit: the update must reach "ready", then the app quits the way a user
//   quits it (macOS: SIGTERM, which Electron handles as app.quit(); Windows:
//   closing the window with close-to-tray off), and must exit. The caller
//   checks that the update installed and nothing reopened the app.
// detect: the update must be offered ("available"). Linux only tells users.
//
// The app runs unmodified: Chromium flags point github.com at the fake
// server, so the installed app-update.yml, provider and channel are the ones
// users have.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, openSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values: opts, positionals: extra } = parseArgs({
  options: {
    exe: { type: 'string' },
    log: { type: 'string' },
    to: { type: 'string' },
    mode: { type: 'string', default: 'install' },
    'github-port': { type: 'string' },
    'cdp-port': { type: 'string', default: '9339' },
    'app-output': { type: 'string' },
  },
  allowPositionals: true,
});
const { exe, log, to, mode } = opts;
if (
  !exe ||
  !log ||
  !to ||
  !opts['github-port'] ||
  !opts['app-output'] ||
  !['install', 'quit', 'detect'].includes(mode)
) {
  console.error(
    'usage: run.mjs --exe <path> --log <path> --to <version> --mode install|quit|detect --github-port <n> --app-output <file>',
  );
  process.exit(2);
}
const cdpPort = opts['cdp-port'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readLog = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
const logStart = readLog().length;
const newLog = () => readLog().slice(logStart);

function fail(message) {
  console.error(`::error::${message}`);
  console.error('--- updater.log since start ---');
  console.error(newLog());
  process.exit(1);
}

async function until(what, ms, probe) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) fail(`timed out after ${ms / 1000}s waiting for ${what}`);
    await sleep(1000);
  }
}

// ── DevTools protocol, to call the page's electronAPI ──────────────────
async function connect() {
  const target = await until('the app window', 90_000, async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      // The main window, not the "updating" box (a data: page).
      return (await res.json()).find(
        (t) => t.type === 'page' && !t.url.startsWith('data:'),
      );
    } catch {
      return undefined;
    }
  });
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('DevTools connection failed'));
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  };
  // Resolves with the expression's value; never for a page that goes away.
  return (expression, awaitPromise = true) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      pending.set(n, (msg) => {
        const err = msg.error ?? msg.result?.exceptionDetails;
        if (err) reject(new Error(JSON.stringify(err)));
        else resolve(msg.result?.result?.value);
      });
      ws.send(
        JSON.stringify({
          id: n,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise, returnByValue: true },
        }),
      );
    });
}

// ── Run ────────────────────────────────────────────────────────────────
const args = [
  `--host-resolver-rules=MAP github.com 127.0.0.1:${opts['github-port']}`,
  '--ignore-certificate-errors',
  `--remote-debugging-port=${cdpPort}`,
  ...extra,
];
console.log(`starting ${exe} ${args.join(' ')}`);
const out = openSync(opts['app-output'], 'a');
const app = spawn(exe, args, { detached: true, stdio: ['ignore', out, out] });
let exited = false;
app.on('exit', (code, signal) => {
  exited = true;
  console.log(`app exited (${code ?? signal})`);
});
app.unref();

const evaluate = await connect();
const want = mode === 'detect' ? 'available' : 'ready';
// Statuses before the page subscribed are replayed by newer preloads; older
// ones may miss them, so ask for a check too. A check while one is pending is
// shared, and a ready update is kept.
// null until the preload has run, which can be after the page target exists.
const status = await until(`the update to reach "${want}"`, 6 * 60_000, () =>
  evaluate(`new Promise((resolve) => {
    const api = window.electronAPI?.updates;
    if (!api) return resolve(null);
    const done = (s) => {
      if (s && (s.state === ${JSON.stringify(want)} || s.state === 'error')) resolve(s);
    };
    api.onStatus(done);
    api.check?.();
    setTimeout(() => resolve(null), 20000);
  })`).catch((err) => {
    console.log(`page not ready: ${err.message}`);
    return null;
  }),
);
console.log(`status: ${JSON.stringify(status)}`);
if (status.state === 'error') fail(`the updater reported an error: ${status.message}`);
if (status.version !== to) fail(`offered ${status.version}, expected ${to}`);
if (mode === 'detect') {
  console.log(`PASS: ${to} offered`);
  try {
    if (process.platform === 'win32') app.kill();
    else process.kill(-app.pid);
  } catch {}
  process.exit(0);
}

if (mode === 'quit') {
  console.log('quitting with the update ready');
  if (process.platform === 'darwin') {
    process.kill(app.pid, 'SIGTERM');
  } else {
    // The window's close button, with close-to-tray off: the last window
    // closing quits the app (window-all-closed).
    await evaluate('window.electronAPI.settings.setMinimizeToTray(false)');
    evaluate('window.electronAPI.window.close()', false).catch(() => {});
  }
  await until('the app to quit', 2 * 60_000, () => exited);
  console.log(newLog());
  console.log('PASS: quit with the update ready');
  process.exit(0);
}

// The "updating" box, by its window title, until the app closes. Its page is
// a data: URL, apart from the main window. The relaunched app has no
// DevTools port; its "Starting…" box is told by the updater log.
const seen = [];
let watching = true;
const watchBox = (async () => {
  while (watching) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      for (const t of await res.json()) {
        if (t.type === 'page' && t.url.startsWith('data:') && seen.at(-1) !== t.title) {
          seen.push(t.title);
          console.log(`box: ${t.title}`);
        }
      }
    } catch {}
    await sleep(100);
  }
})();

// "Restart to update". The page goes away mid-call, so don't wait on it.
console.log('installing');
evaluate('window.electronAPI.updates.install()', false).catch(() => {});
await until('the app to close for the update', 3 * 60_000, () => exited);
watching = false;
await watchBox;
const relaunched = new RegExp(`\\] Meza ${to.replaceAll('.', '\\.')} on `);
await until(`Meza ${to} to start after the install`, 5 * 60_000, () =>
  relaunched.test(newLog()),
);
// "Starting…" shows once the reopened app has read the update it quit for.
await sleep(5000);
const log2 = newLog();
console.log(log2);
const checks = [
  [`"Installing update…" box shown`, seen.includes('Installing update…')],
  [`log: Installing ${to}`, log2.includes(`Installing ${to}`)],
  [
    `reopened app showed "Starting…" (log: Started after updating to ${to})`,
    log2.includes(`Started after updating to ${to}`),
  ],
];
const summary = [
  `#### ${process.platform}: Restart to update -> ${to}`,
  `Box titles seen before the app closed: ${seen.map((t) => `"${t}"`).join(' → ') || 'none'}`,
  ...checks.map(([what, ok]) => `- ${ok ? '✅' : '⚠️'} ${what}`),
  '',
].join('\n');
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
for (const [what, ok] of checks) if (!ok) console.log(`::warning::not seen: ${what}`);
console.log(`PASS: installed and reopened at ${to}`);
