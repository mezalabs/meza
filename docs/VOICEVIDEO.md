# Voice and Video Implementation

## Overview

Meza uses LiveKit as its Selective Forwarding Unit (SFU) for voice and video.
LiveKit is open-source (Apache 2.0), written in Go, and built on the Pion WebRTC
stack. Meza does not implement its own WebRTC server — it delegates all media
routing to LiveKit and manages the lifecycle through a thin Voice Service.

---

## Architecture

```
┌──────────┐   ConnectRPC    ┌───────────────┐   LiveKit SDK    ┌──────────────┐
│  Client  │────────────────►│ Voice Service │────────────────►│   LiveKit    │
│  (React) │                 │    (Go)       │                 │   Server     │
│          │◄────────────────│               │                 │   (SFU)      │
│          │  LiveKit token  │               │                 │              │
│          │                 └───────────────┘                 │              │
│          │                                                   │              │
│          │═══════════════ WebRTC (direct) ═══════════════════│              │
│          │   Audio/Video streams (UDP/DTLS-SRTP)             │              │
└──────────┘                                                   └──────────────┘
```

Key point: The Voice Service only handles room lifecycle and token issuance.
Actual media flows directly between clients and LiveKit via WebRTC — it never
passes through Meza services.

---

## Why SFU (Not P2P or MCU)

| Architecture | CPU Cost | Latency | Scalability | Chosen? |
|-------------|----------|---------|-------------|---------|
| P2P (Mesh) | Zero server | Lowest | Max ~4 users | No |
| MCU (Mixing) | Very high (transcoding) | Medium | Good | No |
| **SFU (Forwarding)** | **Low (forwarding only)** | **Low** | **Hundreds per room** | **Yes** |

SFU receives each participant's stream and forwards it to all others without
transcoding. This matches our "lean infrastructure" goal.

---

## Voice Service (Go)

The Voice Service (`cmd/voice/`) manages the lifecycle:

### Join Flow

1. Client calls `JoinVoiceChannel` RPC with channel ID
2. Service checks channel access (View Channel, and membership for a private channel) and Connect, overrides and timeouts applied
3. Creates LiveKit room (name = `meza-{channelId}`, max 50 participants, 5min empty timeout)
4. Generates LiveKit access token with permission-based grants
5. Publishes voice join event to NATS
6. Returns LiveKit URL + token to client

### Who can see a voice channel

- `GetStreamPreviewToken` needs what joining needs, since its hidden token can subscribe to every track in the room. The client offers no preview to a member who can't connect.
- `GetVoiceChannelState` (who is in the channel, muted or streaming) needs channel access only.
- `GetUserVoiceActivity` leaves out a channel the caller has no access to.

### Room Lifecycle

LiveKit sends webhooks for participant join/leave and room finished events. The Voice Service processes these to keep Meza state in sync via NATS.

---

## Client-Side Voice

Voice is implemented using `@livekit/components-react`:

- **VoicePanel** — Main voice UI with `<LiveKitRoom>`, participant list, and controls
- **VoiceConnectionBar** — Persistent status bar for active connections
- **PersistentVoiceConnection** — Maintains state across pane navigation
- **ScreenSharePane** — Dedicated pane for viewing screen shares
- **SoundboardButton** — Sound effects in voice channels, played into one Unknown-source track per call (granted by Use Soundboard)

The voice store (`packages/core/src/store/voice.ts`) tracks connection state, active channel, and LiveKit credentials.

### Voice keybinds without focus

Toggle mute, Toggle deafen, Push-to-mute and Push-to-deafen (the keybinds marked `global` in `packages/core/src/keybinds/keybinds.ts`) also work while another app or a game has focus. This is **Windows desktop only, and only during a call**. On macOS, Linux and the web they work while Meza has focus, like every other keybind.

- **Renderer** (`utils/globalVoiceBinds.ts` in `@meza/ui`): sends the effective keys to the main process while the call is connected or reconnecting, again when they change, and an empty list when the call ends. DOM events act while the window has focus and the global keys while it hasn't, so nothing fires twice; `utils/bindPresses.ts` sees to that and carries a hold across a focus change.
- **Main process** (`voiceHotkeys.ts`, wired in `voiceHotkeysIpc.ts`): on Windows only, accepts just those four binds, matches the keys, and sends the renderer the bind's id with `press` or `release`. Held binds are released when the binds change, the page goes away, the screen locks or the computer sleeps. A bind of a single key also works with Shift, Ctrl or Alt held, since games use those for sprint and crouch.
- **Helper** (`packages/desktop/native/voice-keys.c`, run by `voiceKeysHelper.ts`): `meza-voice-keys.exe` reads the keyboard with Raw Input (`RIDEV_INPUTSINK`). It is a separate process because a process has one raw input registration per device class, which Chromium may need. It runs only during a call and exits when its stdin closes, so also when Meza crashes. If it can't start or dies, held binds are released, the main process logs it, and the binds work only with focus until the next call.

**Privacy.** Raw Input delivers every key to the helper. It drops all but the bound keys and the modifiers at once, without storing, logging or passing them on. It installs no keyboard hook, injects nothing into other apps, and doesn't take keys away from them.

**Limits**

- While an app running as administrator has focus, Windows hides the keyboard from Meza (unless Meza runs as administrator too): the binds do nothing, and a held one is released. The same goes for the lock screen and UAC prompts. The helper rechecks held keys every 50 ms and lets go after two misses, because their key-up never arrives.
- Binds recorded with AltGr (such as `@` on a German layout) and media keys that a keyboard reports as a consumer control, not as a key, work only with focus.
- Symbols are found in the keyboard layout in use when the call starts or the bind changes. Letters, number pad digits and named keys don't depend on it, and a number pad digit works whatever NumLock is set to.

The helper is built by `pnpm build:voice-keys` (MSVC on Windows; MinGW-w64 elsewhere, to check that it compiles) and packaged next to the asar. See [CLIENT.md](CLIENT.md) for the release build.

---

## Video / Screen Share

Video uses the same LiveKit infrastructure. Screen share publishes a screen capture track via `localParticipant.setScreenShareEnabled()`. Viewers receive the track as `Track.Source.ScreenShare`.

Capture and publish options come from `client/packages/ui/src/utils/streamPresets.ts`:

- **Presets**: LiveKit's `ScreenSharePresets`, plus `h720fps60` and `h1080fps60` for games.
- **Degradation preference** follows the "Optimize for" setting (`contentHint` in the stream settings store): `motion` ("Games & video") publishes with `maintain-framerate`, `detail` ("Text & images") with `maintain-resolution`. LiveKit's own default is `maintain-resolution` for every screen share, which drops frames under CPU load and made game streams choppy. Changing the setting mid-share applies both at once (`StreamSettingsSync`).
- **Auto** (the default) starts as `detail` and switches the live sender to `motion` + `maintain-framerate` while the screen keeps moving, then back once it stops. `screenShareController.ts` samples the sender every 0.5 s; the decision is the pure `stepAuto` in `screenShareAuto.ts`:
  - *Moving*: the capturer delivers at least 10-12 fps (desktop capture delivers a frame only when something changed), encoding all of them would take ≥50% of the bitrate target, and less than 40% of the picture is one exact colour. The last rule (`flatShare.ts`, one small frame sample per interval, Chromium only) tells scrolling text from a game: WebRTC stats look the same for both, but a document keeps its background colour. Elsewhere only the stats decide.
  - *To smooth*: about 1 s of unbroken movement in the first 3 s of a share, 2 s later on.
  - *Back*: 4 s of stillness or text, doubling per return up to 32 s (forgotten after 5 min at sharpness). How well the encoder copes doesn't matter: a game that runs well is still a game.
  - Switches are logged as `[meza:screen-share] auto: …`, kept in `useScreenShareModeStore`, shown in Streaming settings and the share buttons' tooltips, and included in the Measure-stream report.
  - Settings saved before Auto existed migrate to it unless they hold `motion` (`migrateContentHint`): every setter saved the whole state, so a stored `detail` usually wasn't a choice.
- **Resolution** is also steered by the controller, through `sender.setParameters` (pure logic: `screenShareLayers.ts`; `screenShareSender.ts` applies it, reads it back, retries, and corrects it when LiveKit rewrites the encodings after the captured window changes size). Only in `motion`; `detail` is never scaled. The main layer stays above the small layer's 360 px on its short side, so a tall, narrow window may not be scaled at all.
  - *Down for CPU*: the encoder takes over 85% of the frame interval *and* misses frames. Encoding under half the frames, that takes about 3 s; being a little slow, 7.5 s. Encoders recover from a slow start by themselves if there is CPU, so the first 1.5 s count for nothing.
  - *Down for bitrate*: 1.5 s under 0.045 bits per pixel goes straight to the size the bitrate is enough for.
  - *Up*: 6 s of keeping up with room in the bitrate (2.5 s if only the bitrate was short). If the bigger size proves too much, the next try waits 15 s, doubling each time up to 10 min.
  - libwebrtc adapts too, but with software VP8 its CPU check needs about 120 encoded frames per step (15 s at 8 fps), and its quantizer check is off while more than one layer is active.
  - `localStorage['meza:stream_adapt'] = 'off'` turns this and the probes below off from the next share on, to compare or if it misbehaves.
- **Bandwidth estimate.** libwebrtc lets its estimate grow to about 1.5 times what is being sent, so a share that starts from the estimate of a voice-only call can stay near 300 kbps on a fast line. Two things prevent that:
  - *Start bitrate*: `livekit-client` writes `x-google-start-bitrate` into the SDP, but only on the first H.264 payload type Chromium offers (profile 42001f), while the server answers with 42e01f, so the hint was lost. `client/patches/livekit-client@2.26.3.patch` writes it on all of them and caps it at 1 Mbps: libwebrtc probes at 3 and 6 times that, which is enough on a fast line, and higher starts froze viewers on slow ones. Upgrading `livekit-client` means redoing or dropping the patch; pnpm fails the install if it no longer applies.
  - *Probes* (`bandwidthProbe.ts`): while the estimate is under 80% of what the layers could use and nothing is lost, the controller changes the main layer's bitrate cap by 5%, which makes libwebrtc probe. The wait between probes doubles from 1 s to 30 s while they get nowhere.
- **Codec**: Chromium on Windows publishes screen shares as H.264. Media Foundation could hand that to the GPU, but probably doesn't: the server only accepts constrained baseline, which Chromium's hardware encoders leave out by default, so it is OpenH264 in software. `encoderImplementation` and `powerEfficientEncoder` in *Measure stream* say which. OpenH264 treats `detail` as screen content and encodes nearly every frame of a moving game as a key frame; `motion` doesn't. Elsewhere LiveKit's default (VP8) stays. The E2EE worker handles both (see [Voice E2EE](#voice-e2ee)). With E2EE on, LiveKit publishes no backup codec, so viewers must decode H.264.
- **Stream audio** never carries Meza's own sound. Desktop system audio (`audio: 'loopback'` in the main process's display media handler) records everything the computer plays, the voice call included, so viewers would hear themselves. The renderer asks getDisplayMedia for `restrictOwnAudio: true`, which Electron 45 maps to Chromium's `loopbackWithoutChrome` device: Windows 11 process loopback and macOS 14.2+ Core Audio taps leave the app's audio service out. Windows 10, older macOS and Linux can't; there "Share audio" is a separate, off-by-default setting labelled "including the call" (`shareAudioWithCall`). After a desktop share starts, the audio track's `restrictOwnAudio` setting and capability are checked, and audio expected to be clean that isn't is unpublished. On the web, the browser's picker asks about audio; where Chromium can't filter, `systemAudio: 'exclude'` leaves only tab audio. Logic: `utils/screenShareOwnAudio.ts`.

**Diagnostics**: Settings → Streaming → Diagnostics → *Measure stream* samples WebRTC stats for 30 seconds (encoder implementation, encode and capture frame rates, `qualityLimitationReason`, decode drops and freezes for viewers) and copies them as JSON (`utils/streamStats.ts`). To tell the causes apart: `bitrateKbps` at `targetBitrateKbps`, with the target at the preset's cap, means the cap; a target well under the cap with a low `availableOutgoingKbps`, the uplink (`transport` says whether it fell back to TCP or TURN); `encodedFps` under `captureFps` with a high `avgEncodeMs`, the CPU; a high `avgQp`, too few bits for the picture. `keyFrames`, `hugeFrames`, `plis` and `firs` count what happened during the measurement; `total` counts since the encoder started. `codecParameters` shows the negotiated H.264 profile and whether it carries the start-bitrate hint. `screenShareMode.samples` holds the share so far, recorded even if you measure later: half-second steps for the first 30 seconds, then one entry per 5 seconds, with the estimate, transport, loss and frame counts. `inCallSeconds` is how long the call had run when the share started.

---

## Simulcast

The SFU can't re-encode E2EE video, so a viewer whose download can't carry the main layer needs a smaller one to exist. LiveKit can't add a layer to a live share, so every share is published with at least two.

With "Multi-quality broadcasting" off (the default), the second layer is 360p at up to 30 fps, at most 600 kbps and a quarter of the share's bitrate (`getFallbackLayer`). It is always sent: switching it on and off with the streamer's load left viewers on slow lines with nothing.

With it on, the publisher encodes the extra layers from `SIMULCAST_LAYER_MAP` alongside the main one, which multiplies encode cost, and the controller leaves resolution alone.

**Which layer a viewer gets.** The SFU forwards a layer per viewer's choice (Stream quality in the pane). On Auto it starts everyone on the main layer, and takes about 7 s to call a slow line congested, with little or no picture until then (LiveKit 1.9.11 and 1.14.1 alike). So the viewer's client decides sooner (`viewerLayer.ts`, applied by `viewerQuality.ts`): 1 s of at least 10% packet loss asks for the next layer down. With three layers that is the middle one first, since the smallest can be 3 fps. After 30 s it tries the layer above again, and waits twice as long after each failure of that layer. On a lower layer it also asks for 5 fps and then for all frames again if few arrive, which ends the SFU's own rationing sooner.

---

## Audio Processing

Three noise cancellation modes are available:

- **Off** — No noise filtering
- **Standard** — Browser-native WebRTC `noiseSuppression` constraint
- **GIGA** — RNNoise WASM (ML-based, `@jitsi/rnnoise-wasm`) via LiveKit `TrackProcessor` + `AudioWorkletNode`

GIGA mode is the default for devices with >= 4 CPU cores and >= 4GB RAM. It processes 480-sample frames (10ms at 48kHz) through a circular buffer in a dedicated AudioWorklet thread. Browser-native `noiseSuppression` is disabled when GIGA is active to avoid double-processing.

Echo cancellation and auto gain control remain browser-native in all modes.

Key files:
- `packages/ui/src/audio/rnnoise-worklet.ts` — AudioWorkletProcessor with circular buffer + RNNoise WASM
- `packages/ui/src/audio/rnnoise-processor.ts` — LiveKit TrackProcessor implementation
- `packages/core/src/store/audioSettings.ts` — `noiseCancellationMode: 'off' | 'standard' | 'giga'`
- `packages/core/src/utils/hardware.ts` — `canRunGiga()` hardware detection

---

## Scaling LiveKit

### Single Node Capacity

- ~500 audio-only participants
- ~200 video participants
- Depends on CPU and bandwidth

### Multi-Node

LiveKit uses Redis for multi-node coordination. Rooms usually fit on one node; cross-node forwarding is handled automatically.

### TURN Server

For clients behind restrictive NATs/firewalls, LiveKit supports TURN relay (UDP 3478, TLS 5349).

---

## Voice E2EE

All voice and video frames are end-to-end encrypted using LiveKit's frame-level encryption (Insertable Streams / Encoded Transforms API). The SFU forwards opaque encrypted frames without being able to decode them.

### Key Derivation

Voice encryption uses a **domain-separated subkey** derived from the channel's AES-256-GCM key via HKDF-SHA256:

```
voiceKey = HKDF-SHA256(channelKey, salt="meza-voice-e2ee-v1", info=channelId)
```

This ensures the same raw key is never used for both text AES-256-GCM encryption and LiveKit frame-level AES-GCM encryption. A compromise of the voice key cannot directly yield the text encryption key.

### Integration

- **Room options**: E2EE config is passed via the `e2ee` key in `RoomOptions` (not `encryption` — the `@livekit/components-react` replacer only handles `"e2ee"` for stable JSON serialization; using `"encryption"` causes an infinite render loop).
- **Activation**: `room.setE2EEEnabled(true)` must be called explicitly after the room is created. The Room constructor only configures the E2EE infrastructure (worker, key provider); the local participant's `encryptionType` stays `NONE` until this call, which tells the worker to actually encrypt frames.
- **Key provider**: `ExternalE2EEKeyProvider` from `livekit-client` with `ratchetWindowSize: 0` (ratchet disabled — no coordination protocol).
- **Worker**: LiveKit's pre-built `livekit-client/e2ee-worker` handles frame encryption/decryption in a dedicated Web Worker. Do not manually terminate the worker — LiveKit's Room manages its lifecycle, and React Strict Mode would otherwise kill a memoized worker that's still in use.
- **Key lifecycle**: Key set on the provider before `setConnected()`, cleared once the room has hung up, on disconnect and on logout.
- **Browser gate**: `isE2EESupported()` blocks unsupported browsers from joining voice.
- **Status tracking**: `ParticipantEncryptionStatusChanged` updates per-participant `isEncrypted` in the voice participants store. A delayed sync polls `participant.isEncrypted` after connection to catch events missed during mount. The server-side participant poll preserves the client-side `isEncrypted` value since the server has no knowledge of LiveKit E2EE state.
- **Enforcement**: Only warns when a previously-encrypted participant loses encryption (not during initial handshake where status starts as `false`).

### Limitations

- No key rotation during active voice sessions (key at join time = key for session).
- No forward secrecy per voice session (derived from the static channel key).
- Stopping screen share may break E2EE (LiveKit issue #973).
- Metadata leakage: room names, participant identities, and track metadata are visible to the LiveKit server (TLS only).

Trade-off: E2EE prevents server-side recording and transcription.

---

## Permissions Matrix

| Permission | Can Join | Can Speak | Can Stream Video | Can Mute Others |
|-----------|---------|-----------|-----------------|----------------|
| CONNECT_VOICE | Yes | No | No | No |
| SPEAK_VOICE | Yes | Yes | No | No |
| STREAM_VIDEO | Yes | Yes | Yes | No |
| MANAGE_CHANNELS | Yes | Yes | Yes | Yes |
| ADMINISTRATOR | Yes | Yes | Yes | Yes |

Permissions are checked in the Voice Service before issuing LiveKit tokens. The token's `VideoGrant` is configured to match the user's permissions (e.g., `CanPublish` requires `SPEAK_VOICE`, `CanPublishSources` for camera/screen requires `STREAM_VIDEO`).
