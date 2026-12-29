# Client Implementation Guide

## Overview

The Meza client is a TypeScript monorepo that produces three build targets from
shared source code:

1. **Web** — Browser-only SPA served via Vite. No install required.
2. **Desktop** — Electron shell for the bundled web client, with native notifications, tray and update integration.
3. **Core** — Headless library for third-party integrations (bots, CLI tools).

---

## Desktop support on macOS

Electron 45 builds require **macOS 13 Ventura or later**, on both Intel and Apple Silicon. If you use macOS 12 Monterey, keep your last compatible Meza installation. It is not removed by this change, but it cannot run the new build and will not receive updates that require Ventura. Upgrade macOS before updating Meza; do not manually replace the app with a newer DMG on Monterey.

For release maintainers: both architectures read `latest-mac.yml`. The installed updater checks the feed **before** offering or downloading a ZIP. It compares Node's `os.release()` (Darwin 21 on Monterey, 22 on Ventura), not the bundle's `LSMinimumSystemVersion`. Use the desktop release workflow: it checks both ZIPs and adds `minimumSystemVersion: "22.0.0"` to the Mac feed only. Do not publish a raw builder manifest or replace the guarded feed with one. A plist setting or release note alone does not protect existing installs.

## UI Architecture: Pane-First Tiling

The Meza client uses an **i3/sway-inspired tiling window manager** as its primary UI model.
There is no router — the tiling system replaces traditional page navigation.

**Core principle:** Every view is a pane. Chats, settings, profiles, voice — all render
as tiling panes that can be split horizontally/vertically, resized, focused, and closed.

The canonical list of pane types lives in the `PaneContent` union in
`packages/core/src/tiling/types.ts`:

- `channel` — Text channel view (messages, composer, member list)
- `dm` — Direct message conversation
- `voice` — Voice channel panel
- `screenShare` — Screen share viewer (with participant identity)
- `settings` — User settings (with optional section)
- `serverSettings` — Server-specific settings
- `profile` — User profile view
- `serverOnboarding` — Server welcome/rules/onboarding flow
- `getStarted` — New user get started view
- `createServer` — Server creation wizard
- `messageRequests` — DM message requests list
- `friends` — Friends list (with optional tab field)
- `channelSettings` — Channel-specific settings (with serverId and channelId)
- `empty` — Placeholder pane

To add a new view:

1. Add a variant to `PaneContent` (e.g. `{ type: 'myview'; someId: string }`)
2. Handle it in `paneLabel`, `paneIcon`, and `renderPaneContent` in `ContentArea.tsx`
3. Create the view component (outer wrapper must use `flex flex-1 min-h-0 min-w-0`)
4. Add a navigation trigger (sidebar button, keyboard shortcut, or context menu)

**Modals are reserved for transient confirmations and dialogs** (e.g. "Are you sure?" prompts).
New features should default to pane content types, not modals or separate pages.

---

## Monorepo Structure

```
client/
├── packages/
│   ├── core/                       # Platform-agnostic logic
│   │   └── src/
│   │       ├── api/                # ConnectRPC client wrappers (one per service)
│   │       ├── crypto/             # E2EE: key derivation, channel keys, message encrypt/decrypt
│   │       ├── gateway/            # WebSocket gateway client (binary protobuf, auto-reconnect)
│   │       ├── push/               # Web Push notification manager
│   │       ├── store/              # Zustand state management (~26 stores)
│   │       └── tiling/             # i3-style tiling window manager
│   ├── ui/                         # React component library
│   │   └── src/
│   │       ├── components/         # chat/, lobby/, profile/, settings/, shell/, voice/, onboarding/
│   │       ├── hooks/              # useChannelEncryption, useVoiceConnection, etc.
│   │       └── stores/             # UI-specific stores (tiling, navigation, image viewer)
│   ├── web/                        # Browser build target (Vite)
│   ├── desktop/                    # Electron shell
│   ├── mobile/                     # Capacitor (Android/iOS), consumes ../web/dist
│   └── landing/                    # Marketing site (Astro), separate toolchain
├── e2e/                            # Playwright journeys and browser tests (workspace package)
└── gen/                            # Generated protobuf TypeScript, `task gen` (do not edit)
```

`scripts/seed/` sits outside the client workspace with its own lockfile, but
it imports `@meza/core` and `client/gen` at runtime.

---

## Package Manager and Tooling

| Tool | Purpose |
|------|---------|
| pnpm | Package manager (workspace support, disk efficient) |
| Vite | Dev server + production bundler for web target |
| Electron | Desktop shell |
| electron-builder | Desktop packaging and auto-update |
| Vitest | Unit testing (Vite-native, fast) |
| Playwright | E2E testing |
| Biome | Linting and formatting (single tool, fast) |

**Note:** The project uses Tailwind CSS v4 with OKLCH color tokens defined in `@theme` blocks.

Key scripts: `pnpm dev` (web dev server), `task dev:desktop` (Electron, from the repo root), `pnpm build`, `pnpm test`, `pnpm lint`. Regenerate `gen/` with `task gen` from the repo root.

### Toolchain map

The workspace deliberately runs more than one TypeScript and Vite version.
These splits are intentional:

| Where | TypeScript | Vite | Why |
|-------|------------|------|-----|
| Root, `core`, `ui`, `web`, `desktop`, Vitest | 7.0.2 | 6.4.6 | Main toolchain |
| `packages/mobile` | 5.9.3 | n/a | Capacitor's config loader (`cap sync`) needs the TS 5 compiler API (`ModuleKind`, `transpileModule`), which the native TS 7 package doesn't export |
| `packages/landing` | 5.x | 8.4.1 | `@astrojs/check` rejects TS 7; Astro 7 needs Vite 8 and Node ≥ 22.23.4 |
| `scripts/seed` (separate lockfile) | 7.x | n/a | Standalone package |

- A full re-resolve of `client/pnpm-lock.yaml` can quietly bind desktop's
  `electron-vite` or Vitest to landing's Vite 8. Their peer ranges now allow
  it, so pnpm won't object, but both are meant to stay on Vite 6. The `vite-binding` policy check (`task check:policy`)
  fails when that happens.
- `@bufbuild/protobuf`, `@bufbuild/protoc-gen-es` and the `@connectrpc/*`
  packages move together across `client/` and `scripts/seed`. The
  `proto-connect-versions` policy check (`task check:policy`) fails when they
  drift.
- Under TS 7, side-effect imports of CSS and fonts need matching module
  declarations (TS2882).

### Type checking

`pnpm check:all` (from `client/`) is what CI runs; the pre-push hook runs the
same scripts side by side. It chains:

| Script | Covers |
|--------|--------|
| `pnpm check` | `tsc --noEmit` over `packages/*/src` and `gen/meza` |
| `pnpm check:e2e` | `e2e/` |
| `pnpm check:desktop` | desktop main and preload (their own tsconfigs) |
| `pnpm check:landing` | `astro check`, failing on hints as well as errors |
| `pnpm check:seed` | `scripts/seed` (needs its own `pnpm install`) |

The `tsc` scripts are incremental: they keep their build info in
`node_modules/.cache/tsc/` and re-check only what changed since the last run.
Delete that directory to start from scratch.

`pnpm lint` runs Biome with `--error-on-warnings`. All of these are at zero
diagnostics on `main`; keep them there.

### Production builds

CI builds web, desktop (`electron-vite build`, no packaging) and Android
(`cap sync` + `assembleDebug` on JDK 21). It doesn't build iOS or package
desktop installers; the release workflows do that. The real build paths are:

- **Web**: `pnpm --filter @meza/web... build` (what `Dockerfile.client` runs)
- **Desktop**: `DESKTOP_BUILD=1 pnpm --filter @meza/web... build`, then
  `electron-vite build`. The packaging scripts copy `web/dist` over the
  electron-vite renderer (see `task build:desktop`).
  Windows packages also need `pnpm build:voice-keys` first, which compiles
  `packages/desktop/native/voice-keys.c` with MSVC (`package:win` runs it).
  The build fails without the exe. The release workflow also runs it once
  packaged, and checks its signature when a Windows certificate is configured.
  It is for [voice keybinds without focus](VOICEVIDEO.md#voice-keybinds-without-focus).
- **Mobile**: build web, then `cap sync` (`webDir: '../web/dist'`).
  `task build:mobile` does both.

Root `pnpm build` (`pnpm -r build`) is not a substitute for these.

Mobile and native builds need more than sync:

- `cap sync` exits 0 without Xcode or CocoaPods. On iOS it just skips
  `pod install`, so a clean sync doesn't show the app builds.
- Android compiles with **JDK 21**; JDK 17 fails at `assembleDebug`.
- Downloads all go through `saveFile` (`packages/ui/src/utils/saveFile.ts`).
  The native web views silently ignore `<a download>`, so the apps write
  through `@capacitor/filesystem`: to Downloads on Android 11 and later, to a
  temporary file offered in the share sheet on iOS and older Android.
- Platform floors are deliberate. Capacitor stays on 7.x to keep iOS 14 and
  Android API 24, so don't assume iOS 15+ Web APIs (for example Web Locks).
  `packages/web/vite.config.ts` pins `build.target` to Safari 14 / iOS 14
  for the same reason (Vite 7's default is Safari 16). Dependabot ignores
  major bumps of `@capacitor/*`, `@capawesome/*` and `electron`.
  Electron 45 requires macOS 13 (see above).

### Unit tests

Vitest runs in **node only**: no jsdom, happy-dom or Testing Library. Tests
target pure functions (for example `utils/*.test.ts`, `crypto/*.test.ts`).
The one component-like test renders with `renderToStaticMarkup`. To cover
component logic, extract it into a pure helper. Adding a DOM environment is a
deliberate scope decision, not a default.

### Browser tests

`client/e2e/browser/` drives UI components in a real browser with no backend
stack, for behaviour that node-only Vitest can't see, such as whether a click
reaches the page. `task test:browser` builds the fixture page (a
`*.fixture.tsx` in `packages/ui`, never imported by the app) and runs the
specs; so does CI, which doesn't run the journeys. Install the browser as for
the E2E tests below.

### E2E tests

Playwright journeys live in `client/e2e/journeys/` (`01-setup` through
`09-spaces`). Install the browser once:
`cd client/e2e && pnpm exec playwright install chromium`.

- `task test:e2e` and `test:e2e:smoke` bring up a throwaway stack
  (`meza-e2e-<worktree>`, tmpfs data, its own ports), run the journeys
  against it and remove it. See
  [INFRASTRUCTURE.md § E2E stack](INFRASTRUCTURE.md#e2e-stack). They no
  longer need `task start`, and they never wipe a dev stack.
- `task test:e2e:run -- <spec>`, `:headed`, `:ui` and `:debug` run against
  the current worktree's dev stack without wiping it. `task test:e2e:reset`
  runs `helpers/nuke.ts` there, deleting E2E users and their data from
  PostgreSQL and Redis.
- `nuke.ts` refuses to run unless its Postgres host, Redis host and
  `BASE_URL` (if set) are all loopback (`localhost`, `127.0.0.1`, `::1`).

#### Projects and shared state

`playwright.config.ts` chains three projects: `setup` → `actors` →
`chromium`. Playwright runs a selected project's dependencies first, even for
a single spec, and a failed dependency skips everything after it. A broken
stack or a failed registration therefore stops the run with that test's
error, and the journeys report "did not run" rather than failing on a
sign-up screen.

- `setup` (`global-setup.ts`) checks that `BASE_URL` answers
  `/__meza/stack.json` with the expected `MEZA_STACK_ID`, then health-checks
  the services on the stack's ports. A run started outside `task` has no
  `MEZA_STACK_ID` and skips the identity check.
- `actors` (`setup/actors.setup.ts`) registers alice, bob and charlie, saves
  each session, and has alice build Test Server (#general, #voice, #private,
  Admin and Moderator roles) while bob joins it. Its tests run serially and
  stop at the first failure.
- `chromium` runs the journeys in file order with one worker. They share that
  world: each opens its own contexts with `createContext(browser, name)`.
  Journey 3's message requests need charlie never to have messaged anyone, so
  run the whole suite on a fresh stack. A journey that changes a user's
  session, password or keys registers a user of its own (`oneOffUser()`, as
  in journeys 5 and 8) rather than changing a shared one.
- `--no-deps` skips `setup` and `actors` and reuses the sessions an earlier
  run saved. Use it to re-run one journey on a dev stack whose actors
  already exist; without it, registration fails on the existing users.
- `createContext()` throws when `.auth/<name>.json` is missing, naming the
  actor, instead of opening a signed-out context. `createFreshContext()`
  opens a signed-out one (a new device, or a user the test registers).

#### Saved sessions

- `.auth/<user>.json` is a Playwright `storageState` with `indexedDB: true`
  (localStorage and the whole `meza-crypto` database), and
  `.auth/<user>-session.json` holds the `meza-sk` wrapping key, which
  `storageState` doesn't cover. Changes to auth, crypto storage or session
  restore need the full suite. `saveAuth()` writes both owner-only.
- Restore the database whole, never chosen rows. Since #258 the signed-in
  state is the `origin-auth/v1` row in `key-bundle`, hash-bound to the tokens
  in localStorage. Tokens restored without it boot signed out, on the sign-up
  screen, so the journeys fail while smoke stays green. `saveAuth()` in
  `client/e2e/journeys/helpers.ts` throws if that row, the `current` key
  bundle or `meza-sk` is missing when it saves.
- `createContext()` seeds the saved `meza-sk` once per tab, not on every
  load. Re-seeding would put the old key back over the one a later login in
  that tab installs, and the next reload would end on "Sign in to restore
  this tab."
- `AuthPage.registerAndConfirm()` returns only after the
  `KeyService/RegisterPublicKey` response. The shell renders before the
  client publishes the new account's public key, and closing the page in
  that window loses the key, so later key lookups for that user fail.

#### Waiting for the app

- Load, reload and sign in through `openApp()`, `reloadApp()` and
  `AuthPage.loginAndWait()` / `registerAndConfirm()`, not `page.goto('/')`
  plus the Settings button. When the server list arrives, the shell points
  the main pane at the first server's first channel, or at Get Started for a
  user with no server, replacing whatever a test opened before then (the
  create-server wizard, Settings). `settleStartup()` in `pages/Shell.ts`
  waits for the `ListServers` response, its rendering, and that navigation.
- `ChannelPage.selectChannel(name)` waits for that channel's own composer,
  "Message #name", which the app shows only once the channel key is ready.
  Any composer would pass while the previous channel is still shown.
- Wait for conditions, never for time: web-first assertions, `expect.poll`
  on app state (journey 2 polls the debounced emoji cache in localStorage),
  or a specific response (`page.waitForResponse`). The config sets one
  15 s expect timeout; pass a longer one only for slow work: key derivation,
  key distribution, voice.
- No optional steps: `if (await x.isVisible())`, `.catch(() => false)` and
  retry loops around clicks let a step skip itself or hide a failed load.
  Missing UI must fail. `softStep()` is for checks that should be reported
  without stopping the chapter, not for UI that may or may not appear.
- Prefer role and label locators. A badge becomes part of a button's
  accessible name (a mention count on a channel, a count on a DM), and so
  does the hidden "Unread messages" on an unread channel, so locate those by
  `title` or by the leading name, as the helpers in `pages/Shell.ts` do. To
  check that a channel shows as unread, use `expectChannelUnread()`: it also
  looks at the brighter name, which is all a sighted user gets. Shared locators and flows (create server, invite,
  join, log out) live in `pages/`.

#### Checks and artifacts

- Emojis render as Twemoji `<img alt="😀">`, not text. Use `emoji()` and
  `emojiButton()` from `pages/ChannelPage.ts` (also methods on `ChannelPage`).
  They build `img[alt=...]` locators. Don't use `hasText`.
- Journeys and setup import `test` and `expect` from `client/e2e/fixtures`,
  not `@playwright/test`. Its automatic `e2eeConsole` fixture watches every
  browser context the test opens. It fails the test on any `[E2EE]` console
  error unless the test declares it with `e2eeConsole.allow(/.../)`. Only
  allow errors the scenario causes on purpose.
- Keep `@playwright/test` at 1.65.1 or later. Older releases bundle a yauzl
  whose read streams never end on Node 26. The trace merge after each test
  then hangs, and a test whose body passed fails at the 120 s timeout with a
  truncated `trace.zip`. With `--trace off` the same test passes.
- A green run still isn't proof of everything: don't count a voice tile or a
  "connecting" state as proof that media works.
- Traces, screenshots and videos are kept only for failed tests
  (`retain-on-failure`). Registration and recovery show recovery phrases and
  pass them to `fill()`, and a trace records both, so a failed setup or
  journey 5 leaves phrases of throwaway accounts in `trace.zip`. Keep
  `test-results/`, `playwright-report/` and `.auth/` private and out of git.

---

## State Management

Use Zustand for global state. It is lightweight, TypeScript-native, and avoids
the boilerplate of Redux while supporting middleware (persistence, devtools).

### Store Architecture

```
┌──────────────────────────────────────────────────────────────────────┐
│                          Zustand Stores                              │
├──────────┬──────────┬───────────┬───────────┬────────────────────────┤
│ authStore│ msgStore │ chanStore │serverStore│ + 22 more stores       │
│          │          │           │           │                        │
│ token    │ messages │ channels  │ servers   │ dms, members, roles,   │
│ user     │ by chan  │ by server │ list      │ presence, typing,      │
│          │          │           │           │ reactions, pins,       │
│          │          │           │           │ emojis, sounds, voice, │
│          │          │           │           │ permissions, invite,   │
│          │          │           │           │ users, read-state,     │
│          │          │           │           │ friends, blocks,       │
│          │          │           │           │ audioSettings, gateway │
└────┬─────┴────┬─────┴─────┬─────┴─────┬─────┴──────────┬────────────┘
     │          │           │           │                │
     └──────────┴───────────┴───────────┴────────────────┘
                            │
              ┌─────────────┼─────────────┐
              │             │             │
    ┌─────────▼──────┐ ┌───▼─────────┐ ┌─▼───────────────┐
    │ ConnectRPC API │ │   Gateway   │ │  Push Manager   │
    │ (8 services)   │ │ (WebSocket) │ │ (Web Push)      │
    └────────────────┘ └─────────────┘ └─────────────────┘
```

### Store Pattern

Each store follows the same pattern — a `create<State>()` call with state + action functions. Stores are indexed by domain entity (e.g., messages indexed by channel ID). Gateway events dispatch directly into stores, triggering React re-renders.

```typescript
// Example: creating a typed Zustand store
export const useMessageStore = create<MessageState>((set) => ({
  byChannel: {},
  addMessage: (channelId, message) => set((state) => ({ ... })),
}));
```

### Message history

The message store holds one contiguous window of each channel's messages,
oldest first, at most `MESSAGE_WINDOW_MAX` (500). A channel opens on its
latest page. Scrolling near the top loads the page `before` the oldest
loaded message, and after a jump (`around` a message) scrolling near the
bottom loads the page `after` the newest, until the live end. A page that
would push the window past its bound drops messages from the far end, so
paging up a long way leaves the present: the channel goes to historical
mode, live messages are buffered, and paging back down (or Return to
Present) returns to it.

Live messages sent while the gateway was disconnected never arrive, so a
disconnect marks every window (`markGaps`). The next latest page either
reaches back past the mark or drops what is before it, and paging loads
those messages again.

- `core/src/utils/message-paging.ts`: the pure parts (joining a page onto
  the window, dedupe, trimming, merging a refetched latest page, which pages
  a scroll position calls for, scroll anchoring). Unit-tested.
- `core/src/api/message-history.ts`: `loadOlderMessages` and
  `loadNewerMessages`, one request per channel and direction, each page
  decrypted through `decryptFetchedMessages` (which fetches older key
  versions on demand).
- `ui/src/components/chat/useHistoryScroll.ts`: triggers paging and keeps
  the rows on screen still as pages, images, embeds and decryption change
  the height above them. The list sets `overflow-anchor: none` and anchors
  itself, as WebKit has no native scroll anchoring.

### Sending text

The composer clears as soon as a text message is entered. From then on the
outbox (`core/src/store/outbox.ts`, `core/src/api/outbox.ts`) holds it, until
the server has it. `UnsentMessages` shows the ones that failed, or that take
longer than `SEND_SLOW_MS`, above the composer of their channel, with Retry,
Copy text and Discard.

- **Order:** a composer sends one message at a time. One that fails doesn't
  hold back those behind it, so a retried message lands after them.
- **Reload:** the outbox is plaintext, so like drafts it stays in memory and a
  reload loses it. The browser asks before leaving while it holds anything
  (not in Electron, where that would block quitting).
- **No answer:** an attempt ends after `SEND_TIMEOUT_MS`. After that, a
  dropped connection or a server error, the server may have stored the message
  all the same. The outbox keeps the attempt's ciphertext, which is unique. If
  it turns up among the channel's messages, the message was sent and leaves the
  outbox. Retry looks for it on the server first, and sends nothing if that
  check fails. The exception is a check refused for lack of permission (no Read
  Message History): Retry then sends, as live messages still reach that person
  and would have cleared a stored one.

Messages with attachments don't use the outbox: the composer keeps them, with
their caption, until they are sent.

---

## WebSocket Gateway Client

The gateway WebSocket client is implemented in `packages/core/src/gateway/gateway.ts`. It uses a binary Protobuf protocol over WebSocket with the following features:

- **Protocol:** Binary Protobuf-encoded `GatewayEnvelope` frames
- **Opcodes:** IDENTIFY, READY, HEARTBEAT, HEARTBEAT_ACK, EVENT, SEND_MESSAGE, TYPING_START, RESUME
- **Connection flow:** WebSocket connect → IDENTIFY with JWT → receive READY (user data, servers, channels) → begin heartbeat loop
- **Auto-reconnect:** Exponential backoff from 1 to 30 seconds, reset by READY. Gives up after 10 attempts in a row that never open a socket
- **Event dispatch:** Incoming events are decoded and dispatched to the appropriate Zustand stores (messages, presence, typing, channels, members, voice state)
- **Resumption:** On reconnect, sends RESUME with session ID and last sequence number to replay missed events

### Session renewal

When a request is answered `unauthenticated`, `packages/core/src/api/client.ts` exchanges the refresh token for a new pair and repeats the request. A claim stored in IndexedDB (`auth/ownership.ts`) lets only one window send the token.

- **The server rejects the refresh token** (`unauthenticated` with a Connect error body): the session ends in every window. This deletes the login, identity key bundle, cached channel keys, cached public keys, key verifications and local settings from the device. The sign-in screen follows, without a reason. When the gateway closes the socket with `session ended`, the client renews at once, so a device signed out from elsewhere doesn't wait for its next request.
- **Anything else** (`unavailable`, `internal`, no network, no answer in 30 seconds): nothing is deleted. The claim is released, the request fails with `unavailable`, and the client retries on its own after 1 second, doubling to 60, with jitter. All windows share that wait, so an outage costs one refresh per delay however many requests fail.
- **The window holding the claim is closed or reloaded:** the claim expires after 60 seconds and another window may take it.

Federated servers renew the same way per server, in memory. Only a rejection marks the server as failed; its membership is kept either way.

### Gateway Provider (React)

The gateway connection is managed by the UI layer and integrates with the Zustand stores. Events from the gateway update stores directly, which causes React components to re-render.

---

## Push Notifications

The client supports Web Push notifications for background delivery when the tab is not active.

- **`packages/core/src/push/push-manager.ts`** — Manages the push subscription lifecycle: registers the service worker, requests notification permission, subscribes to Web Push via VAPID key from the server, and sends the subscription to the backend via `RegisterDevice`
- **`packages/web/public/sw-push.js`** — Service worker that receives push events (metadata only, E2EE-compatible), displays native notifications, and handles click-to-navigate

The push system is E2EE-compatible: push payloads contain only metadata (channel name, sender name), never message content. The actual message is fetched and decrypted when the user opens the app.

---

## Voice and Screen Share Components

Voice is fully implemented using LiveKit:

- **`VoicePanel.tsx`** — Main voice UI, renders LiveKit room with participant list and controls
- **`VoiceConnectionBar.tsx`** — Persistent bar showing active voice connection status
- **`PersistentVoiceConnection.tsx`** — Maintains voice connection across pane navigation
- **`ScreenSharePane.tsx`** — Dedicated pane for viewing screen shares
- **`SoundboardButton.tsx`** — The call controls' soundboard button and its sound grid; playback lives in `utils/soundboardPlayer.ts`, which keeps one published track per call

The voice store (`packages/core/src/store/voice.ts`) tracks connection state (connecting, connected, reconnecting), the active channel, and LiveKit credentials.

---

## ConnectRPC Client Setup

The API client uses `@connectrpc/connect-web` with a shared transport that auto-attaches the JWT from the auth store. Each service gets its own typed client instance (e.g., `authClient`, `chatClient`).

```typescript
// High-level usage
const res = await authClient.login({ email, password });
const messages = await chatClient.getMessages({ channelId, limit: 50 });
```

---

## Electron Desktop Shell

The desktop build is currently a minimal stub that loads the web app in a BrowserWindow with `contextIsolation: true`.

> **[Planned]** Full desktop features including native notifications, system tray, auto-update, preload/context bridge, and deep linking are planned but not yet implemented.

---

## Browser-Only Mode Considerations

The browser build has no Electron APIs.

Platform detection (`isElectron()`, `getBaseUrl()`) is implemented in `packages/core/src/utils/platform.ts`.

### Browser Limitations and Workarounds

| Limitation | Workaround |
|-----------|------------|
| IndexedDB can be cleared | Server-side encrypted key backup (see ENCRYPTION.md) |
| No background execution | Service Worker for push notifications |
| Tab suspension | Reconnect on visibility change |
| No system tray | Favicon badge counter |
| 64KB WebSocket frame limit | Chunking for large payloads |

### Tab Visibility Handling

The gateway client listens for `visibilitychange` events and automatically reconnects when a suspended tab becomes visible again.

---

## Development Workflow

```bash
# Install dependencies
pnpm install

# Start web dev server (hot reload)
pnpm dev

# Start desktop dev (Electron, loads this worktree's Vite; run from the repo root)
task dev:desktop

# Run all tests
pnpm test

# Lint and format
pnpm lint

# Build for production
pnpm build
```

---

## Accessibility

- All interactive elements must be keyboard navigable
- Use semantic HTML (`<nav>`, `<main>`, `<article>`, `<button>`)
- ARIA labels on icon-only buttons
- Focus management: trap focus in modals, return focus on close
- Respect `prefers-reduced-motion` for animations
- Respect `prefers-color-scheme` for default theme
- Screen reader announcements for new messages (aria-live region)
