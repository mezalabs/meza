// The "updating" box: what it shows, and its page. Kept free of `electron`
// imports so Vitest (node) can load it. The window is in updateWindow.ts.

import { isNewer } from './updateFlow.js';

/**
 * What the box shows. `percent: null` is a download of unknown size, drawn as
 * an indeterminate bar, as are installing and starting.
 */
export type BoxState =
  | { step: 'checking' }
  | { step: 'downloading'; version: string; percent: number | null }
  | { step: 'installing'; version: string }
  | { step: 'starting' }
  | {
      step: 'failed';
      during: 'check' | 'download' | 'install';
      /** The running version, which the user can carry on with. */
      currentVersion: string;
    };

/** The box's buttons, by their element ids. */
const BOX_ACTIONS = ['retry', 'continue', 'openRelease'] as const;
export type BoxAction = (typeof BOX_ACTIONS)[number];

export function isBoxAction(value: unknown): value is BoxAction {
  return (BOX_ACTIONS as readonly unknown[]).includes(value);
}

/** The update the app quit to install, saved so the next launch can tell. */
export interface PendingRelaunch {
  version: string;
  /** Date.now() when the app quit for it. */
  at: number;
}

/** The box as the updater drives it. The window is in updateWindow.ts. */
export interface UpdateBox {
  /** What it shows, or null when it is closed. */
  readonly state: BoxState | null;
  /** Opens the box, or moves it to another state. */
  show(state: BoxState): void;
  close(): void;
  /** Brings an open box forward. False when it is closed. */
  focus(): boolean;
  /**
   * A button, or `close`: the user closed the window, which stays open until
   * the handler closes it.
   */
  onAction(handler: (action: BoxAction | 'close') => void): void;
}

/** Where the pending relaunch is kept between runs (store.ts). */
export interface RelaunchMarker {
  save(pending: PendingRelaunch | null): void;
  /** Reads and clears it. */
  take(): PendingRelaunch | null;
}

// An install that began longer ago than this is no longer what this launch
// is about: the user quit, or reopened the app much later.
const RELAUNCH_WINDOW_MS = 15 * 60 * 1000;

/**
 * What this launch is, given the update the last run quit to install:
 * `started` when it is that version (or later), `failed` when the old version
 * opened again (Windows' installer reopens it when the install fails), and
 * `none` when there was no such update, or it was too long ago.
 */
export function relaunchOutcome(
  pending: PendingRelaunch | null,
  runningVersion: string,
  now: number,
): 'none' | 'started' | 'failed' {
  if (!pending || typeof pending.version !== 'string') return 'none';
  const age = now - pending.at;
  if (!(age >= 0 && age <= RELAUNCH_WINDOW_MS)) return 'none';
  return isNewer(pending.version, runningVersion) ? 'failed' : 'started';
}

/** What the page draws: computed here, so the page holds no wording. */
export interface BoxView {
  title: string;
  detail: string;
  /** 0-100 for a known amount, null for an indeterminate bar. */
  percent: number | null;
  /** Shows the buttons in place of the bar. */
  failed: boolean;
}

export function boxView(state: BoxState): BoxView {
  const busy = (title: string, detail = '', percent: number | null = null) => ({
    title,
    detail,
    percent,
    failed: false,
  });
  switch (state.step) {
    case 'checking':
      return busy('Checking for updates…');
    case 'downloading': {
      const { percent, version } = state;
      return busy(
        'Downloading update…',
        percent === null
          ? `Version ${version}`
          : `Version ${version} · ${Math.floor(percent)}%`,
        percent === null ? null : Math.min(100, Math.max(0, percent)),
      );
    }
    case 'installing':
      return busy(
        'Installing update…',
        `Meza will reopen at version ${state.version}`,
      );
    case 'starting':
      return busy('Starting…');
    case 'failed':
      return {
        title: {
          check: "Couldn't check for updates",
          download: "Couldn't download the update",
          install: "Couldn't install the update",
        }[state.during],
        detail: `You can keep using version ${state.currentVersion}.`,
        percent: null,
        failed: true,
      };
  }
}

/**
 * The box's page, self-contained so it shows whatever the main window loads
 * (a configured server may serve an older web app, or be unreachable). The
 * view (boxView) arrives over the preload in preload/updateBox.ts.
 */
export function boxPageHtml(iconDataUrl: string | null): string {
  const icon = iconDataUrl
    ? `<img class="icon" src="${iconDataUrl}" alt="" draggable="false">`
    : '<div class="icon placeholder"></div>';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Updating Meza</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; }
  body {
    background: #121212; color: #ededed;
    font: 13px/1.4 system-ui, -apple-system, "Segoe UI", Ubuntu, sans-serif;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 28px 24px 24px; text-align: center; user-select: none;
    -webkit-app-region: drag; cursor: default;
  }
  .icon { width: 88px; height: 88px; margin-bottom: 20px; }
  .placeholder { border-radius: 20px; background: #1b1b1b; }
  .busy .icon { animation: breathe 2.4s ease-in-out infinite; }
  @keyframes breathe { 50% { transform: scale(0.94); } }
  h1 { font-size: 15px; font-weight: 600; margin: 0; }
  .detail { color: #8c8c8c; font-size: 12px; margin-top: 4px; min-height: 17px; }
  .bar { width: 100%; height: 4px; border-radius: 2px; background: #1f1f1f;
         overflow: hidden; margin-top: 16px; position: relative; }
  .fill { height: 100%; width: 0; border-radius: 2px; background: #6cf2b2;
          transition: width 200ms linear; }
  .bar.indeterminate .fill { position: absolute; width: 35%;
          animation: slide 1.3s ease-in-out infinite; transition: none; }
  @keyframes slide { from { left: -35%; } to { left: 100%; } }
  .failed h1 { color: #f4514f; }
  .actions { display: none; flex-direction: column; gap: 8px; width: 100%; margin-top: 18px; }
  .failed .actions { display: flex; }
  .failed .bar { display: none; }
  button, .link { -webkit-app-region: no-drag; font: inherit; cursor: pointer; }
  button { border: 0; border-radius: 6px; padding: 7px 12px; font-weight: 500; }
  button:focus-visible, .link:focus-visible { outline: 2px solid #6cf2b2; outline-offset: 2px; }
  .primary { background: #6cf2b2; color: #0b0b0b; }
  .primary:hover { background: #8af5c3; }
  .secondary { background: #1f1f1f; color: #ededed; }
  .secondary:hover { background: #2a2a2a; }
  .link { background: none; color: #8c8c8c; padding: 2px; font-size: 12px; text-decoration: underline; }
  .link:hover { color: #ededed; }
</style>
</head>
<body class="busy">
  ${icon}
  <h1 id="title" role="status" aria-live="polite">Checking for updates…</h1>
  <div class="detail" id="detail"></div>
  <div class="bar indeterminate" id="bar"><div class="fill" id="fill"></div></div>
  <div class="actions">
    <button class="primary" id="retry">Try again</button>
    <button class="secondary" id="continue">Continue with this version</button>
    <button class="link" id="openRelease">Download from GitHub</button>
  </div>
<script>
  const $ = (id) => document.getElementById(id);
  function render(v) {
    if (!v) return;
    $('title').textContent = v.title;
    $('detail').textContent = v.detail;
    document.title = v.title;
    document.body.className = v.failed ? 'failed' : 'busy';
    const known = typeof v.percent === 'number';
    $('bar').classList.toggle('indeterminate', !known);
    $('fill').style.width = known ? v.percent + '%' : '';
    if (v.failed && !document.activeElement?.matches('button')) $('retry').focus();
  }
  for (const id of ${JSON.stringify(BOX_ACTIONS)}) {
    $(id).addEventListener('click', () => window.updateBox?.act(id));
  }
  window.updateBox?.onState(render);
</script>
</body>
</html>`;
}
