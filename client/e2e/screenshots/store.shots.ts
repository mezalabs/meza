import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  test,
} from '@playwright/test';
import pg from 'pg';
import { AuthPage } from '../pages/AuthPage';
import { ChannelPage } from '../pages/ChannelPage';
import { serverButton } from '../pages/Shell';
import { installMediaProbe } from '../pages/VoiceMedia';
import { CAPTIONS, type Caption } from './captions';
import { DEVICES, type StoreDevice } from './devices';

/**
 * Store screenshots: sign in as the showcase viewer (scripts/seed, preset
 * `showcase`), open each screen at each store size, and save it twice:
 * output/raw/<device>/ as the device shows it, and output/<device>/ with a
 * caption above it. Plus Google Play's feature graphic, in output/.
 *
 * Friends sit in a voice channel for each device's shots, so the call, the
 * sidebar and the member list all show people around.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const OUTPUT = join(HERE, 'output');

// scripts/seed/src/lib/ids.ts SHOWCASE_VIEWER and the hub's names.
const VIEWER = { email: 'sbysb@seed.meza.local', password: 'password123' };
const SERVER = 'the hub';

/**
 * How long ago the conversation happened. The page's clock is set this long
 * after the seed ran, so messages read "34 minutes ago" rather than "just
 * now", however long ago the stack was seeded.
 */
// The extra half minute keeps messages sent a few seconds after the viewer
// was created clear of the 33/34 minute boundary.
const CLOCK_OFFSET_MS = 34 * 60_000 + 30_000;

/** When the seed created the viewer: seconds before it sent the messages. */
async function seededAt(): Promise<number> {
  const client = new pg.Client({
    host: process.env.MEZA_DB_HOST ?? 'localhost',
    port: Number(process.env.MEZA_DB_PORT ?? 5432),
    database: process.env.MEZA_DB_NAME ?? 'meza',
    user: process.env.MEZA_DB_USER ?? 'meza',
    password: process.env.MEZA_DB_PASSWORD ?? 'meza',
  });
  await client.connect();
  try {
    const res = await client.query<{ created_at: Date }>(
      'SELECT created_at FROM users WHERE email = $1',
      [VIEWER.email],
    );
    const row = res.rows[0];
    if (!row)
      throw new Error(`${VIEWER.email} not found: run the showcase seed`);
    return row.created_at.getTime();
  } finally {
    await client.end();
  }
}

let clockTime: number | undefined;

const GEIST = readFileSync(
  join(
    HERE,
    '../../packages/web/node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2',
  ),
).toString('base64');

type Form = StoreDevice['form'];

interface Shot {
  name: string;
  caption: Caption;
  /** The layouts the shot is taken in; both when unset. */
  forms?: Form[];
  /** Bring the signed-in app to the screen. */
  open: (page: Page) => Promise<void>;
  /** Called before the viewer signs in, e.g. to give it a microphone. */
  prepare?: (page: Page) => Promise<void>;
  /**
   * On a phone, capture at the device's own viewport rather than the zoomed
   * store one, for a screen with more on it than the zoomed one has room
   * for. Tablets have room enough.
   */
  fullViewport?: boolean;
  /** A piece of real UI, pulled out and set over the phone. */
  card?: {
    label: string;
    /** Called before sign-in, e.g. to hold back a request. */
    prepare?: (page: Page) => Promise<void>;
    /** Bring the app to the element and screenshot it. */
    capture: (page: Page) => Promise<Buffer>;
  };
}

const GENERAL = 'nav[aria-label="Channels"] [data-channel-type]';

const SHOTS: Shot[] = [
  {
    name: '01-conversation',
    caption: CAPTIONS.encrypted,
    open: async (page) => {
      await openHub(page);
      await page
        .locator(GENERAL)
        .filter({ hasText: /^general/ })
        .click();
      const list = page.locator('[data-testid="message-list"]');
      await expect(
        list.getByText('damn the game has that many bugs? not a good sign'),
      ).toBeVisible();
      await expect(list.getByText('34 minutes ago').first()).toBeVisible();
    },
    card: {
      label: 'What the server sees',
      // Without its channel key the app can't decrypt, and shows each
      // message as it is stored: ciphertext.
      prepare: async (page) => {
        await page.route('**/meza.v1.KeyService/GetKeyEnvelopes', () => {});
      },
      capture: async (page) => {
        await openHub(page);
        await page
          .locator(GENERAL)
          .filter({ hasText: /^general/ })
          .click();
        const message = page
          .locator('[data-message-id]')
          .filter({ hasText: 'grassman' })
          .first();
        await expect(
          message.getByRole('status', { name: 'Encrypted message' }),
        ).toBeVisible();
        return message.screenshot({ animations: 'disabled' });
      },
    },
  },
  {
    name: '02-voice',
    caption: CAPTIONS.voice,
    fullViewport: true,
    prepare: installMediaProbe,
    open: async (page) => {
      await openHub(page);
      await joinCall(page);
      // The call's chat, at its latest message.
      const chat = page.locator('[data-testid="message-list"]');
      await chat.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(
        chat.getByText('damn the game has that many bugs? not a good sign'),
      ).toBeInViewport();
    },
  },
  {
    name: '03-self-host',
    caption: CAPTIONS.selfHost,
    forms: ['phone'],
    prepare: stubSelfHostedServer,
    open: joinSelfHostedServer,
  },
  {
    // The call in one pane, #general in another.
    name: '03-panes',
    caption: CAPTIONS.panes,
    forms: ['tablet'],
    prepare: installMediaProbe,
    open: async (page) => {
      await openHub(page);
      await joinCall(page);
      await page
        .locator(GENERAL)
        .filter({ hasText: /^general/ })
        .click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Split left' }).click();
      await expect(
        page.getByText('damn the game has that many bugs? not a good sign'),
      ).toHaveCount(2);
      // The split remounts the call's pane: wait for its stream again.
      await streamShowing(page);
    },
  },
  {
    // The server as a phone opens it: its channels, and who's in the call,
    // with nothing else on the screen.
    name: '04-no-ads',
    caption: CAPTIONS.noAds,
    forms: ['phone'],
    open: async (page) => {
      await openHub(page);
      const channels = page.locator('nav[aria-label="Channels"]');
      for (const name of ['crobhu', 'grassman', 'GORRILA']) {
        await expect(channels.getByText(name, { exact: true })).toBeVisible({
          timeout: 30_000,
        });
      }
    },
  },
  {
    name: '04-self-host',
    caption: CAPTIONS.selfHost,
    forms: ['tablet'],
    prepare: stubSelfHostedServer,
    open: joinSelfHostedServer,
  },
];

/**
 * A friend's server on their own Meza, joined from its invite link. The
 * instance is answered here: meza.home.arpa is the name reserved for home
 * networks, so it can't be anyone's real server.
 */
const SELF_HOSTED = {
  url: 'https://meza.home.arpa',
  inviteCode: 'k7f2q9xd',
  name: 'the basement',
  memberCount: 6,
};

async function stubSelfHostedServer(page: Page): Promise<void> {
  // Our server would fetch the invite link to find the instance.
  await page.route(
    '**/meza.v1.FederationService/ResolveRemoteInvite',
    (route) =>
      route.fulfill({
        json: {
          instanceUrl: SELF_HOSTED.url,
          inviteCode: SELF_HOSTED.inviteCode,
        },
      }),
  );
  // The preview comes from the instance itself, cross-origin.
  await page.route(`${SELF_HOSTED.url}/**`, (route) => {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': 'POST, OPTIONS',
    };
    if (route.request().method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: cors });
    }
    if (!route.request().url().endsWith('/meza.v1.ChatService/ResolveInvite')) {
      return route.abort();
    }
    return route.fulfill({
      headers: cors,
      json: {
        server: { id: 'self-hosted', name: SELF_HOSTED.name },
        memberCount: SELF_HOSTED.memberCount,
      },
    });
  });
}

async function joinSelfHostedServer(page: Page): Promise<void> {
  await openHub(page);
  await page.getByRole('button', { name: 'Join server' }).click();
  await page
    .locator('#invite-code')
    .fill(`${SELF_HOSTED.url}/invite/${SELF_HOSTED.inviteCode}`);
  await page.getByRole('button', { name: 'Preview' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(SELF_HOSTED.name)).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Join Remote Server' }),
  ).toBeVisible();
}

/** The friends in gamer-chat while each device's shots are taken. */
const CALL: Voice = {
  channel: 'gamer-chat',
  members: [
    { name: 'crobhu', role: 'stream' },
    { name: 'grassman', role: 'mute' },
    { name: 'gorrila', role: 'quiet' },
  ],
};

/** Join the call and wait until it shows everyone, and the stream. */
async function joinCall(page: Page): Promise<void> {
  // Opening a voice channel only shows its lobby: joining is the lobby's
  // Join Voice. Not ChannelPage.joinVoice, which looks in <main>: a phone
  // shows the lobby without one.
  await page
    .locator(GENERAL)
    .filter({ hasText: /^gamer-chat/ })
    .click();
  const lobby = page.getByTestId('voice-lobby');
  await lobby.getByRole('button', { name: 'Join Voice', exact: true }).click();
  await expect(lobby.getByText('Encrypted', { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  // The call as the lobby shows it (the sidebar lists it too).
  for (const name of ['crobhu', 'grassman', 'GORRILA']) {
    await expect(lobby.getByText(name, { exact: true }).first()).toBeVisible({
      timeout: 30_000,
    });
  }
  await expect(lobby.getByTitle('Sharing screen')).toBeVisible();
  await expect(lobby.getByTitle('Muted')).toBeVisible();
  await streamShowing(page);
}

/** A stream on screen has its first frame. */
async function streamShowing(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() =>
        [...document.querySelectorAll('video')].some(
          (v) =>
            v.checkVisibility() &&
            v.readyState >= 2 &&
            v.videoWidth > 0 &&
            v.currentTime > 0,
        ),
      ),
    )
    .toBe(true);
}

/**
 * Sign the members in, each in a browser of its own with a synthetic
 * microphone, and connect them to the voice channel. Returns a function
 * that hangs them all up.
 */
interface Voice {
  channel: string;
  // No deafen: other clients don't show it yet (they ignore the
  // 'deafen' data message), so it would read as muted anyway.
  // quiet: unmuted, but the mic is silent, so they don't show as speaking.
  members: { name: string; role?: 'stream' | 'mute' | 'quiet' }[];
}

/** Share a still as the screen: the game in assets/stream.jpg. */
async function shareScreen(page: Page, still: Buffer): Promise<void> {
  await page.evaluate(
    async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
      // Redraw so the track keeps producing frames.
      setInterval(() => ctx.drawImage(img, 0, 0), 100);
      ctx.drawImage(img, 0, 0);
      navigator.mediaDevices.getDisplayMedia = async () =>
        canvas.captureStream(10);
    },
    `data:image/jpeg;base64,${still.toString('base64')}`,
  );
  await page
    .locator('main')
    .getByTitle('Share screen', { exact: true })
    .click();
  await expect(
    // Its title goes on to name the stream's quality mode.
    page.locator('main').getByTitle(/^Stop sharing/),
  ).toBeVisible();
}

/** Replace the probe's pulsed tone with silence: in the call, not talking. */
async function silenceMicrophone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const devices = navigator.mediaDevices;
    const tone = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
      if (!constraints?.audio || constraints.video) return tone(constraints);
      const ctx = new AudioContext();
      await ctx.resume();
      return ctx.createMediaStreamDestination().stream;
    };
  });
}

async function joinVoice(
  browser: Browser,
  voice: Voice,
): Promise<() => Promise<void>> {
  const contexts: BrowserContext[] = [];
  for (const { name: member, role } of voice.members) {
    const context = await browser.newContext({
      serviceWorkers: 'block',
      baseURL: test.info().project.use.baseURL,
    });
    contexts.push(context);
    const page = await context.newPage();
    // The bots run unseen: surface their errors when a step fails.
    page.on('console', (m) => {
      if (m.type() === 'error') console.log(`[${member}] ${m.text()}`);
    });
    clockTime ??= (await seededAt()) + CLOCK_OFFSET_MS;
    await page.clock.setFixedTime(clockTime);
    await installMediaProbe(page);
    if (role === 'quiet') await silenceMicrophone(page);
    const auth = new AuthPage(page);
    await auth.goto();
    await auth.login(`${member}@seed.meza.local`, VIEWER.password);
    await expect(serverButton(page, SERVER)).toBeVisible({ timeout: 60_000 });
    await openHub(page);
    const still =
      role === 'stream'
        ? await readFile(new URL('assets/stream.jpg', import.meta.url))
        : undefined;
    await new ChannelPage(page).joinVoice(voice.channel);
    if (still) {
      await shareScreen(page, still);
    }
    if (role === 'mute') {
      await page.locator('main').getByTitle('Mute', { exact: true }).click();
      await expect(
        page.locator('main').getByTitle('Unmute', { exact: true }),
      ).toBeVisible();
    }
  }
  return async () => {
    for (const context of contexts) await context.close();
  };
}

async function openHub(page: Page): Promise<void> {
  await serverButton(page, SERVER).click();
  await expect(
    page.locator('nav[aria-label="Channels"] [data-channel-type]').first(),
  ).toBeVisible();
}

async function signIn(page: Page): Promise<void> {
  const auth = new AuthPage(page);
  await auth.goto();
  await auth.login(VIEWER.email, VIEWER.password);
  await expect(serverButton(page, SERVER)).toBeVisible({ timeout: 60_000 });
}

/** What a phone adds around the WebView: its safe areas and status bar. */
async function dressAsDevice(page: Page, device: StoreDevice): Promise<void> {
  const { top, bottom } = device.insets;
  await page.addStyleTag({
    content: `
      .safe-top { padding-top: ${top}px !important; }
      .safe-bottom { padding-bottom: ${bottom}px !important; }
      *, *::before, *::after { caret-color: transparent !important; }
      ::-webkit-scrollbar { display: none !important; }
      * { scrollbar-width: none !important; }
    `,
  });
  if (!device.statusBar) return;
  // A clean bar, as both stores ask: full signal and battery, no
  // notifications.
  const bar =
    device.statusBar === 'ios'
      ? {
          css: `padding:6px 34px 0 52px;font:600 17px -apple-system,'SF Pro Text',system-ui,sans-serif;letter-spacing:-0.2px`,
          html: `<span>9:41</span><span style="display:flex;gap:7px;align-items:center">
            <svg width="19" height="12" viewBox="0 0 19 12" fill="#fff"><rect x="0" y="8" width="3.2" height="4" rx="1"/><rect x="5" y="5.5" width="3.2" height="6.5" rx="1"/><rect x="10" y="3" width="3.2" height="9" rx="1"/><rect x="15" y="0" width="3.2" height="12" rx="1"/></svg>
            <svg width="17" height="12" viewBox="0 0 17 12" fill="#fff"><path d="M8.5 2.5c2.4 0 4.6.9 6.3 2.5l1.2-1.2A10.6 10.6 0 0 0 8.5.8 10.6 10.6 0 0 0 1 3.8L2.2 5A8.9 8.9 0 0 1 8.5 2.5Zm0 3.4c1.5 0 2.9.6 3.9 1.5l1.2-1.2a7.2 7.2 0 0 0-10.2 0l1.2 1.2c1-1 2.4-1.5 3.9-1.5Zm0 3.4c.6 0 1.1.2 1.5.6L8.5 11.4 7 9.9c.4-.4.9-.6 1.5-.6Z"/></svg>
            <svg width="27" height="13" viewBox="0 0 27 13" fill="none"><rect x=".5" y=".5" width="23" height="12" rx="3.8" stroke="#fff" opacity=".4"/><rect x="2" y="2" width="20" height="9" rx="2.5" fill="#fff"/><path d="M25 4.5v4c.8-.3 1.3-1.1 1.3-2s-.5-1.7-1.3-2Z" fill="#fff" opacity=".4"/></svg>
          </span>`,
        }
      : {
          css: `padding:0 16px 0 20px;font:500 14px Roboto,system-ui,sans-serif`,
          html: `<span>9:41</span><span style="display:flex;gap:6px;align-items:center">
            <svg width="15" height="12" viewBox="0 0 15 12" fill="#fff"><path d="M7.5 12 0 3.2A11.4 11.4 0 0 1 7.5.5 11.4 11.4 0 0 1 15 3.2Z"/></svg>
            <svg width="12" height="12" viewBox="0 0 12 12" fill="#fff"><path d="M12 0v12H0Z"/></svg>
            <svg width="8" height="13" viewBox="0 0 8 13" fill="#fff"><rect x="2.5" y="0" width="3" height="1.5" rx=".5"/><rect x="0" y="1.5" width="8" height="11.5" rx="1.2"/></svg>
          </span>`,
        };
  await page.evaluate(
    ({ height, css, html }) => {
      const el = document.createElement('div');
      el.setAttribute('aria-hidden', 'true');
      el.style.cssText = `position:fixed;inset:0 0 auto 0;height:${height}px;z-index:2147483647;pointer-events:none;display:flex;align-items:center;justify-content:space-between;color:#fff;${css}`;
      el.innerHTML = html;
      document.body.append(el);
    },
    { height: top, ...bar },
  );
}

/** A signed-in page at the given viewport, dressed as the device. */
async function capture<T>(
  browser: Browser,
  device: StoreDevice,
  viewport: { width: number; height: number },
  run: (page: Page) => Promise<T>,
  prepare?: (page: Page) => Promise<void>,
): Promise<T> {
  const phone = device.form === 'phone';
  const context = await browser.newContext({
    viewport,
    // As many pixels as the store image gives the screen, however far the
    // viewport is zoomed.
    deviceScaleFactor: (device.scale * device.viewport.width) / viewport.width,
    isMobile: phone,
    hasTouch: phone,
    colorScheme: 'dark',
    serviceWorkers: 'block',
    baseURL: test.info().project.use.baseURL,
  });
  try {
    const page = await context.newPage();
    clockTime ??= (await seededAt()) + CLOCK_OFFSET_MS;
    await page.clock.setFixedTime(clockTime);
    await prepare?.(page);
    await signIn(page);
    await dressAsDevice(page, device);
    const shot = await run(page);
    return shot;
  } finally {
    await context.close();
  }
}

const LOCK = `<svg viewBox="0 0 256 256" fill="currentColor"><path d="M208,80H176V56a48,48,0,0,0-96,0V80H48A16,16,0,0,0,32,96V208a16,16,0,0,0,16,16H208a16,16,0,0,0,16-16V96A16,16,0,0,0,208,80ZM96,56a32,32,0,0,1,64,0V80H96ZM208,208H48V96H208V208Zm-68-56a12,12,0,1,1-12-12A12,12,0,0,1,140,152Z"/></svg>`;

const FONT_FACE = `@font-face { font-family: Geist; src: url(data:font/woff2;base64,${GEIST}) format('woff2'); font-weight: 100 900; }`;
const BACKGROUND =
  'linear-gradient(180deg, #0b1d15 0%, #10402a 42%, #3ee08f 82%, #6affb0 100%)';
const png = (b: Buffer) => `data:image/png;base64,${b.toString('base64')}`;

/** Render HTML at an exact pixel size, as a JPEG (no alpha, as stores ask). */
async function render(
  browser: Browser,
  size: { width: number; height: number },
  html: string,
  layout?: () => void,
): Promise<Buffer> {
  const context = await browser.newContext({
    viewport: size,
    deviceScaleFactor: 1,
  });
  try {
    const page = await context.newPage();
    await page.setContent(html);
    await page.evaluate(() => document.fonts.ready);
    for (const img of await page.locator('img').all()) {
      await expect(img).toHaveJSProperty('complete', true);
    }
    if (layout) await page.evaluate(layout);
    return await page.screenshot({ type: 'jpeg', quality: 95 });
  } finally {
    await context.close();
  }
}

/**
 * The store image: a short caption, the app's screen under it, and an
 * optional card of real UI over it. In portrait the screen runs off the
 * bottom; in landscape it fits whole. At the store's exact pixel size.
 */
async function composite(
  browser: Browser,
  device: StoreDevice,
  screen: Buffer,
  caption: Caption,
  card?: { label: string; image: Buffer },
  /**
   * The first message's top left, in CSS px: the card ends above it, and
   * starts no further left (on a tablet, not over the sidebar).
   */
  anchor = { x: 0, y: 0 },
  /** The CSS width the screen was captured at. */
  viewportWidth = device.storeViewport.width,
): Promise<Buffer> {
  const W = device.viewport.width * device.scale;
  const H = device.viewport.height * device.scale;
  const landscape = W > H;
  // Type and frames scale with this, so a caption keeps its weight on any
  // shape of image.
  const c = landscape ? H * 0.6 : Math.min(W, H * 0.46);
  const u = (f: number) => `${Math.round(c * f)}px`;
  const frame = {
    phone: { pad: 0.02, radius: 0.12, inner: 0.1 },
    tablet: { pad: 0.022, radius: 0.06, inner: 0.04 },
    none: { pad: 0, radius: 0.045, inner: 0.045 },
  }[device.frame ?? 'none'];
  const html = `<!doctype html><html><head><style>
    ${FONT_FACE}
    html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; }
    body { position: relative; font-family: Geist, system-ui, sans-serif; background: ${BACKGROUND}; }
    .caption { position: absolute; top: ${Math.round(H * 0.045)}px; left: 6%; right: 6%; text-align: center; }
    h1 { margin: 0; font-size: ${u(0.112)}; font-weight: 900; line-height: 0.95; letter-spacing: -0.02em; text-transform: uppercase; color: #effff6; }
    p { white-space: nowrap; margin: ${u(0.028)} 0 0; font-size: ${u(0.043)}; font-weight: 500; color: #8fffc4; }
    .device {
      position: absolute; box-sizing: border-box;
      background: ${device.frame ? '#050505' : 'transparent'}; padding: ${u(frame.pad)}; border-radius: ${u(frame.radius)};
      box-shadow: ${device.frame ? `0 0 0 ${u(0.004)} #2a2a2a, ` : `0 0 0 ${u(0.003)} rgba(255,255,255,.1), `}0 ${u(0.04)} ${u(0.12)} rgba(0,0,0,.55);
    }
    .screen { height: 100%; border-radius: ${u(frame.inner)}; overflow: hidden; background: #121212; }
    .screen img { display: block; width: 100%; }
    .card {
      position: absolute; box-sizing: border-box;
      background: #1b1b1b; border: ${u(0.003)} solid rgba(106,255,176,.45);
      border-radius: ${u(0.05)}; padding: ${u(0.035)} ${u(0.035)} ${u(0.03)};
      box-shadow: 0 ${u(0.03)} ${u(0.09)} rgba(0,0,0,.6);
    }
    .label { display: flex; align-items: center; gap: ${u(0.015)}; margin-bottom: ${u(0.02)};
      color: #6affb0; font-size: ${u(0.036)}; font-weight: 600; }
    .label svg { width: ${u(0.042)}; height: ${u(0.042)}; }
    .card img { display: block; width: 100%; }
  </style></head><body>
    <div class="caption"><h1>${caption.title}</h1><p>${caption.subtitle}</p></div>
    <div class="device"><div class="screen"><img src="${png(screen)}"></div></div>
    ${card ? `<div class="card"><div class="label">${LOCK}${card.label}</div><img src="${png(card.image)}"></div>` : ''}
    <script>window.__layout = ${JSON.stringify({ W, H, landscape, c, anchor, viewportWidth })}</script>
  </body></html>`;
  return render(browser, { width: W, height: H }, html, () => {
    const L = (
      window as unknown as {
        __layout: {
          W: number;
          H: number;
          landscape: boolean;
          c: number;
          anchor: { x: number; y: number };
          viewportWidth: number;
        };
      }
    ).__layout;
    const q = <T extends HTMLElement>(sel: string) =>
      document.querySelector(sel) as T;
    // Keep the subtitle on one line, so it can't run into the screen.
    const sub = q('.caption p');
    const box = q('.caption');
    let size = Number.parseFloat(getComputedStyle(sub).fontSize);
    while (sub.scrollWidth > box.clientWidth && size > 10) {
      size -= 2;
      sub.style.fontSize = `${size}px`;
    }
    // The screen goes under the caption. In portrait it is as wide as the
    // margins allow and runs off the bottom; in landscape it fits whole.
    const device = q('.device');
    const shot = q<HTMLImageElement>('.screen img');
    const pad = Number.parseFloat(getComputedStyle(device).paddingLeft);
    const top = box.getBoundingClientRect().bottom + L.H * 0.035;
    let width = L.W * 0.86;
    let height = L.H;
    if (L.landscape) {
      const room = L.H - top - L.H * 0.05;
      const aspect = shot.naturalWidth / shot.naturalHeight;
      width = Math.min(L.W * 0.9, (room - 2 * pad) * aspect + 2 * pad);
      height = (width - 2 * pad) / aspect + 2 * pad;
    }
    Object.assign(device.style, {
      top: `${top}px`,
      left: `${(L.W - width) / 2}px`,
      width: `${width}px`,
      height: `${height}px`,
    });
    // The card sits in the empty space above the first message, so it
    // hides none of the conversation, and never over the caption.
    const card = document.querySelector<HTMLElement>('.card');
    if (!card) return;
    const screenBox = shot.getBoundingClientRect();
    const k = screenBox.width / L.viewportWidth;
    const right = screenBox.right - L.c * 0.03;
    const left = Math.max(
      screenBox.left + L.anchor.x * k - L.c * 0.02,
      right - screenBox.width * 0.74,
    );
    const cardWidth = Math.min(right - left, L.c * 0.95);
    card.style.width = `${cardWidth}px`;
    card.style.left = `${right - cardWidth}px`;
    const end = L.anchor.y
      ? screenBox.top + L.anchor.y * k
      : screenBox.top + screenBox.height * 0.4;
    card.style.top = `${Math.max(
      end - card.offsetHeight - screenBox.width * 0.02,
      top + L.c * 0.03,
    )}px`;
  });
}

async function save(dir: string, file: string, data: Buffer): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, file), data);
}

for (const device of DEVICES) {
  test.describe(device.id, () => {
    let hangUp: (() => Promise<void>) | undefined;
    test.beforeAll(async ({ browser }) => {
      test.setTimeout(120_000);
      hangUp = await joinVoice(browser, CALL);
    });
    test.afterAll(async () => {
      await hangUp?.();
    });
    for (const shot of SHOTS) {
      if (shot.forms && !shot.forms.includes(device.form)) continue;
      test(shot.name, async ({ browser }) => {
        test.setTimeout(240_000);
        await takeShot(browser, device, shot);
      });
    }
  });
}

async function takeShot(browser: Browser, device: StoreDevice, shot: Shot) {
  const settle = async (page: Page) => {
    await shot.open(page);
    await page.evaluate(() => document.fonts.ready);
    return page.screenshot({ animations: 'disabled', caret: 'hide' });
  };
  // As the device shows it, for uploads without a caption.
  const raw = await capture(
    browser,
    device,
    device.viewport,
    settle,
    shot.prepare,
  );
  await save(join(OUTPUT, 'raw', device.id), `${shot.name}.png`, raw);

  const full = shot.fullViewport && device.form === 'phone';
  const { screen, firstMessage } = full
    ? { screen: raw, firstMessage: undefined }
    : await capture(
        browser,
        device,
        device.storeViewport,
        async (page) => {
          const screen = await settle(page);
          const messages = page.locator('[data-message-id]');
          const first =
            shot.card && (await messages.count()) > 0
              ? await messages.first().boundingBox()
              : null;
          return {
            screen,
            firstMessage: first ? { x: first.x, y: first.y } : undefined,
          };
        },
        shot.prepare,
      );
  // The card's UI comes from the phone layout on every device: a tablet's
  // message runs the width of its pane, and would shrink to nothing.
  const cardDevice = device.form === 'phone' ? device : DEVICES[0];
  const card = shot.card && {
    label: shot.card.label,
    image: await capture(
      browser,
      cardDevice,
      cardDevice.storeViewport,
      shot.card.capture,
      shot.card.prepare,
    ),
  };
  const final = await composite(
    browser,
    device,
    screen,
    shot.caption,
    card,
    firstMessage,
    full ? device.viewport.width : device.storeViewport.width,
  );
  await save(join(OUTPUT, device.id), `${shot.name}.jpg`, final);
}

/**
 * Google Play's feature graphic, 1024×500: the logo and the landing page's
 * headline beside the conversation on a phone. Play crops its edges in some
 * places, so the words keep to the middle.
 */
test('play-feature-graphic', async ({ browser }) => {
  test.setTimeout(120_000);
  const phone = DEVICES.find((d) => d.id === 'iphone-6.9');
  if (!phone) throw new Error('iphone-6.9 is not in DEVICES');
  const screen = await capture(
    browser,
    phone,
    phone.storeViewport,
    async (page) => {
      await SHOTS[0].open(page);
      return page.screenshot({ animations: 'disabled', caret: 'hide' });
    },
  );
  const astro = readFileSync(
    join(HERE, '../../packages/landing/src/components/MezaLogo.astro'),
    'utf8',
  );
  const logo = astro
    .slice(astro.indexOf('<svg'), astro.indexOf('</svg>') + '</svg>'.length)
    .replace(/class=\{className\}\s*/, '');
  const html = `<!doctype html><html><head><style>
    ${FONT_FACE}
    html, body { margin: 0; width: 1024px; height: 500px; overflow: hidden; }
    body { position: relative; font-family: Geist, system-ui, sans-serif;
      background: radial-gradient(120% 140% at 85% 100%, #3ee08f 0%, #10402a 45%, #0b1d15 100%); }
    .words { position: absolute; left: 96px; top: 0; bottom: 0; width: 470px;
      display: flex; flex-direction: column; justify-content: center; }
    .words svg { width: 250px; height: auto; color: #6affb0; margin-bottom: 30px; }
    h1 { margin: 0; font-size: 46px; line-height: 1.08; font-weight: 800; letter-spacing: -0.02em; color: #effff6; }
    .phone { position: absolute; left: 618px; top: 64px; width: 300px; height: 640px;
      background: #050505; padding: 7px; border-radius: 44px; box-sizing: border-box;
      box-shadow: 0 0 0 1.5px #2a2a2a, 0 24px 60px rgba(0,0,0,.55); }
    .phone div { height: 100%; border-radius: 37px; overflow: hidden; }
    .phone img { display: block; width: 100%; }
  </style></head><body>
    <div class="words">${logo}<h1>Private conversations, zero compromises</h1></div>
    <div class="phone"><div><img src="${png(screen)}"></div></div>
  </body></html>`;
  await save(
    OUTPUT,
    'play-feature-graphic.jpg',
    await render(browser, { width: 1024, height: 500 }, html),
  );
});

/**
 * Google Play's listing icon: 512×512, a 32-bit PNG. The iOS app icon,
 * full-bleed as Play wants it (Play rounds the corners itself).
 */
test('play-icon', async ({ browser }) => {
  const icon = readFileSync(
    join(
      HERE,
      '../../packages/mobile/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png',
    ),
  );
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    // Play asks for a 32-bit PNG. A page screenshot of an opaque image comes
    // out as 24-bit RGB, but a canvas always encodes RGBA.
    const dataUrl = await page.evaluate(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 512;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no 2d context');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, 512, 512);
      return canvas.toDataURL('image/png');
    }, png(icon));
    const out = Buffer.from(dataUrl.split(',')[1], 'base64');
    await save(OUTPUT, 'play-icon.png', out);
  } finally {
    await context.close();
  }
});
