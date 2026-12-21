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
import { serverButton } from '../pages/Shell';
import { installMediaProbe } from '../pages/VoiceMedia';
import { CAPTIONS, type Caption } from './captions';
import { DEVICES, type StoreDevice } from './devices';

/**
 * Store screenshots: sign in as the showcase viewer (scripts/seed, preset
 * `showcase`), open each screen at each store size, and save it twice:
 * output/raw/<device>/ as the device shows it, and output/<device>/ with a
 * caption above it.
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

interface Shot {
  name: string;
  caption: Caption;
  /** Bring the signed-in app to the screen. */
  open: (page: Page) => Promise<void>;
  /** Called before the viewer signs in, e.g. to give it a microphone. */
  prepare?: (page: Page) => Promise<void>;
  /**
   * Capture at the device's own viewport rather than the zoomed store one,
   * for a screen with more on it than the zoomed one has room for.
   */
  fullViewport?: boolean;
  /** Friends in a voice channel for the length of the shot. */
  voice?: Voice;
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
    voice: {
      channel: 'gamer-chat',
      members: [
        { name: 'crobhu', role: 'stream' },
        { name: 'grassman', role: 'mute' },
        { name: 'gorrila', role: 'quiet' },
      ],
    },
    prepare: installMediaProbe,
    open: async (page) => {
      await openHub(page);
      // A voice channel connects on tap.
      await page
        .locator(GENERAL)
        .filter({ hasText: /^gamer-chat/ })
        .click();
      // The call as the lobby shows it (the sidebar lists it too).
      const lobby = page.getByTestId('voice-lobby');
      for (const name of ['crobhu', 'grassman', 'GORRILA']) {
        await expect(
          lobby.getByText(name, { exact: true }).first(),
        ).toBeVisible({
          timeout: 30_000,
        });
      }
      await expect(lobby.getByTitle('Sharing screen')).toBeVisible();
      await expect(lobby.getByTitle('Muted')).toBeVisible();
      // The stream's first frame has arrived.
      await expect
        .poll(() =>
          page.evaluate(() =>
            [...document.querySelectorAll('video')].some(
              (v) => v.readyState >= 2 && v.videoWidth > 0,
            ),
          ),
        )
        .toBe(true);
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
];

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
    await page
      .locator(GENERAL)
      .filter({ hasText: new RegExp(`^${voice.channel}`) })
      .click();
    await expect(
      page.locator('main').getByText('Encrypted', { exact: true }),
      `${member}: connected to ${voice.channel}`,
    ).toBeVisible({ timeout: 30_000 });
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
  if (device.statusBar !== 'ios') return;
  await page.evaluate((height) => {
    const bar = document.createElement('div');
    bar.setAttribute('aria-hidden', 'true');
    bar.style.cssText = `position:fixed;inset:0 0 auto 0;height:${height}px;z-index:2147483647;pointer-events:none;display:flex;align-items:center;justify-content:space-between;padding:6px 34px 0 52px;color:#fff;font:600 17px -apple-system,'SF Pro Text',system-ui,sans-serif;letter-spacing:-0.2px`;
    bar.innerHTML = `<span>9:41</span><span style="display:flex;gap:7px;align-items:center">
      <svg width="19" height="12" viewBox="0 0 19 12" fill="#fff"><rect x="0" y="8" width="3.2" height="4" rx="1"/><rect x="5" y="5.5" width="3.2" height="6.5" rx="1"/><rect x="10" y="3" width="3.2" height="9" rx="1"/><rect x="15" y="0" width="3.2" height="12" rx="1"/></svg>
      <svg width="17" height="12" viewBox="0 0 17 12" fill="#fff"><path d="M8.5 2.5c2.4 0 4.6.9 6.3 2.5l1.2-1.2A10.6 10.6 0 0 0 8.5.8 10.6 10.6 0 0 0 1 3.8L2.2 5A8.9 8.9 0 0 1 8.5 2.5Zm0 3.4c1.5 0 2.9.6 3.9 1.5l1.2-1.2a7.2 7.2 0 0 0-10.2 0l1.2 1.2c1-1 2.4-1.5 3.9-1.5Zm0 3.4c.6 0 1.1.2 1.5.6L8.5 11.4 7 9.9c.4-.4.9-.6 1.5-.6Z"/></svg>
      <svg width="27" height="13" viewBox="0 0 27 13" fill="none"><rect x=".5" y=".5" width="23" height="12" rx="3.8" stroke="#fff" opacity=".4"/><rect x="2" y="2" width="20" height="9" rx="2.5" fill="#fff"/><path d="M25 4.5v4c.8-.3 1.3-1.1 1.3-2s-.5-1.7-1.3-2Z" fill="#fff" opacity=".4"/></svg>
    </span>`;
    document.body.append(bar);
  }, top);
}

/** A signed-in page at the given viewport, dressed as the device. */
async function capture<T>(
  browser: Browser,
  device: StoreDevice,
  viewport: { width: number; height: number },
  run: (page: Page) => Promise<T>,
  prepare?: (page: Page) => Promise<void>,
): Promise<T> {
  const mobile = device.statusBar !== null;
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: device.scale,
    isMobile: mobile,
    hasTouch: mobile,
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

/**
 * The store image: a short caption, the app in a phone that runs off the
 * bottom, and an optional card of real UI over it. At the store's exact
 * pixel size; all measures scale with its width.
 */
async function composite(
  browser: Browser,
  device: StoreDevice,
  screen: Buffer,
  caption: Caption,
  card?: { label: string; image: Buffer },
  /** Where the card must end: the top of the first message, in CSS px. */
  cardAbove = 0,
  /** The CSS width the screen was captured at. */
  viewportWidth = device.storeViewport.width,
): Promise<Buffer> {
  const W = device.viewport.width * device.scale;
  const H = device.viewport.height * device.scale;
  const u = (f: number) => `${Math.round(W * f)}px`;
  const context = await browser.newContext({
    viewport: { width: W, height: H },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  const png = (b: Buffer) => `data:image/png;base64,${b.toString('base64')}`;
  await page.setContent(`<!doctype html><html><head><style>
    @font-face { font-family: Geist; src: url(data:font/woff2;base64,${GEIST}) format('woff2'); font-weight: 100 900; }
    html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; }
    body {
      position: relative; font-family: Geist, system-ui, sans-serif;
      background: linear-gradient(180deg, #0b1d15 0%, #10402a 42%, #3ee08f 82%, #6affb0 100%);
    }
    .caption { position: absolute; top: ${Math.round(H * 0.05)}px; left: 6%; right: 6%; text-align: center; }
    h1 { margin: 0; font-size: ${u(0.112)}; font-weight: 900; line-height: 0.95; letter-spacing: -0.02em; text-transform: uppercase; color: #effff6; }
    p { white-space: nowrap; margin: ${u(0.028)} 0 0; font-size: ${u(0.043)}; font-weight: 500; color: #8fffc4; }
    .phone {
      position: absolute; left: 7%; right: 7%; top: ${Math.round(H * 0.2)}px; height: ${H}px;
      background: #050505; padding: ${u(0.02)}; border-radius: ${u(0.12)};
      box-shadow: 0 0 0 ${u(0.004)} #2a2a2a, 0 ${u(0.04)} ${u(0.12)} rgba(0,0,0,.55);
    }
    .screen { height: 100%; border-radius: ${u(0.1)}; overflow: hidden; background: #121212; }
    .screen img { display: block; width: 100%; }
    .card {
      position: absolute; right: 3.5%; top: ${Math.round(H * 0.33)}px; width: 74%;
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
    <div class="phone"><div class="screen"><img src="${png(screen)}"></div></div>
    ${card ? `<div class="card"><div class="label">${LOCK}${card.label}</div><img src="${png(card.image)}"></div>` : ''}
  </body></html>`);
  await page.evaluate(async () => {
    await document.fonts.ready;
    // Keep the subtitle on one line, so it can't run into the phone.
    const sub = document.querySelector<HTMLElement>('.caption p');
    const box = sub?.parentElement;
    if (!sub || !box) return;
    let size = Number.parseFloat(getComputedStyle(sub).fontSize);
    while (sub.scrollWidth > box.clientWidth && size > 10) {
      size -= 2;
      sub.style.fontSize = `${size}px`;
    }
  });
  for (const img of await page.locator('img').all()) {
    await expect(img).toHaveJSProperty('complete', true);
  }
  // Set the card in the empty space above the first message, so it hides
  // none of the conversation.
  await page.evaluate(
    ({ above, viewportWidth }) => {
      const card = document.querySelector<HTMLElement>('.card');
      const shot = document.querySelector<HTMLElement>('.screen img');
      if (!card || !shot || !above) return;
      const box = shot.getBoundingClientRect();
      const y = box.top + above * (box.width / viewportWidth);
      card.style.top = `${y - card.offsetHeight - box.width * 0.02}px`;
    },
    { above: cardAbove, viewportWidth: viewportWidth },
  );
  // JPEG: the stores reject an alpha channel, and JPEG never has one.
  const out = await page.screenshot({ type: 'jpeg', quality: 95 });
  await context.close();
  return out;
}

async function save(dir: string, file: string, data: Buffer): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, file), data);
}

for (const device of DEVICES) {
  test.describe(device.id, () => {
    for (const shot of SHOTS) {
      test(shot.name, async ({ browser }) => {
        const hangUp = shot.voice && (await joinVoice(browser, shot.voice));
        test.info().setTimeout(240_000);
        try {
          await takeShot(browser, device, shot);
        } finally {
          await hangUp?.();
        }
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

  const { screen, firstMessage } = shot.fullViewport
    ? { screen: raw, firstMessage: 0 }
    : await capture(
        browser,
        device,
        device.storeViewport,
        async (page) => {
          const screen = await settle(page);
          const messages = page.locator('[data-message-id]');
          const first =
            (await messages.count()) > 0
              ? await messages.first().boundingBox()
              : null;
          return { screen, firstMessage: first?.y ?? 0 };
        },
        shot.prepare,
      );
  const card = shot.card && {
    label: shot.card.label,
    image: await capture(
      browser,
      device,
      device.storeViewport,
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
    shot.fullViewport ? device.viewport.width : device.storeViewport.width,
  );
  await save(join(OUTPUT, device.id), `${shot.name}.jpg`, final);
}
