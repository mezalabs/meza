import type { Page } from '@playwright/test';

/**
 * Observes a page's WebRTC media from outside the app, for the voice journey.
 *
 * The voice panel's "Encrypted" badge only means the join RPC returned a
 * LiveKit token (useVoiceConnection sets status 'connected' before the room
 * even dials), so it proves nothing about media. This probe records every
 * RTCPeerConnection the page creates and every encoded-stream transform
 * attached to a sender or receiver, then reads the connections' stats.
 *
 * On Chromium, livekit-client's E2EE runs through createEncodedStreams (it
 * skips RTCRtpScriptTransform there). Its decrypt transform drops any frame it
 * cannot decrypt, so a receiver with that transform whose decoded track is
 * audible (measureRemoteAudio) is playing frames that were decrypted, not
 * passed through.
 *
 * Call installMediaProbe before the page's first navigation. It also gives the
 * page a synthetic microphone (see below), so no launch flags are needed.
 */

type ProbeState = {
  pcs: RTCPeerConnection[];
  encodedStreams: { sender: string[]; receiver: string[] };
};

type ProbeWindow = typeof globalThis & {
  __mezaE2EMedia?: ProbeState;
  RTCPeerConnection: typeof RTCPeerConnection;
};

export type InboundAudio = {
  packetsReceived: number;
  bytesReceived: number;
  totalSamplesReceived: number;
  concealedSamples: number;
  /**
   * Recorded for the report only: Chromium leaves it at 0 when remote audio
   * plays through Web Audio, as the app's does (webAudioMix), even while the
   * track is audible.
   */
  totalAudioEnergy: number;
};

export type MediaSnapshot = {
  /** Peer connections the page created that are not closed. */
  openPeerConnections: number;
  /** Track kinds of the senders/receivers given an encoded-stream transform. */
  encodedStreams: { sender: string[]; receiver: string[] };
  inboundAudio: InboundAudio;
  outboundAudioPacketsSent: number;
  /** Energy of this page's own microphone, before encoding. */
  capturedAudioEnergy: number;
};

export async function installMediaProbe(page: Page): Promise<void> {
  await installFakeMicrophone(page);
  await page.addInitScript(() => {
    const w = globalThis as ProbeWindow;
    if (w.__mezaE2EMedia || typeof w.RTCPeerConnection !== 'function') return;
    const state: ProbeState = {
      pcs: [],
      encodedStreams: { sender: [], receiver: [] },
    };
    w.__mezaE2EMedia = state;

    const Original = w.RTCPeerConnection;
    class ProbedPeerConnection extends Original {
      constructor(...args: ConstructorParameters<typeof RTCPeerConnection>) {
        super(...args);
        state.pcs.push(this as unknown as RTCPeerConnection);
      }
    }
    w.RTCPeerConnection = ProbedPeerConnection;

    // Not in the DOM typings: Chromium's insertable streams API.
    type WithEncodedStreams = { createEncodedStreams?: () => unknown };
    const wrap = (
      proto: WithEncodedStreams & { track?: MediaStreamTrack | null },
      list: string[],
    ) => {
      const original = proto.createEncodedStreams;
      if (typeof original !== 'function') return;
      proto.createEncodedStreams = function (
        this: { track?: MediaStreamTrack | null },
        ...args: unknown[]
      ) {
        list.push(this.track?.kind ?? 'unknown');
        return original.apply(this, args as []);
      };
    };
    wrap(
      RTCRtpSender.prototype as unknown as WithEncodedStreams,
      state.encodedStreams.sender,
    );
    wrap(
      RTCRtpReceiver.prototype as unknown as WithEncodedStreams,
      state.encodedStreams.receiver,
    );
  });
}

/**
 * Answer the page's audio getUserMedia with a synthetic microphone: a 440 Hz
 * tone pulsed twice a second, made with Web Audio. Each peer then publishes
 * audible audio without Chromium's fake-device launch flags, which would put
 * the journey in a worker group of its own and run it out of order.
 */
async function installFakeMicrophone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const devices = navigator.mediaDevices;
    if (!devices?.getUserMedia) return;
    const original = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
      if (!constraints?.audio) return original(constraints);
      const ctx = new AudioContext();
      await ctx.resume();
      const tone = ctx.createOscillator();
      tone.frequency.value = 440;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      // Pulse the tone: 0.5 ± 0.5 at 2 Hz.
      const pulse = ctx.createOscillator();
      pulse.type = 'square';
      pulse.frequency.value = 2;
      const depth = ctx.createGain();
      depth.gain.value = 0.25;
      pulse.connect(depth).connect(gain.gain);
      const bias = ctx.createConstantSource();
      bias.offset.value = 0.25;
      bias.connect(gain.gain);
      const out = ctx.createMediaStreamDestination();
      tone.connect(gain).connect(out);
      tone.start();
      pulse.start();
      bias.start();
      const stream = out.stream;
      if (constraints.video) {
        const video = await original({ video: constraints.video });
        for (const track of video.getVideoTracks()) stream.addTrack(track);
      }
      return stream;
    };
  });
}

/** Answer the page's getDisplayMedia with an animated 16:9 canvas, no picker. */
export async function installFakeScreen(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const devices = navigator.mediaDevices;
    if (!devices) return;
    devices.getDisplayMedia = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const g = canvas.getContext('2d');
      let hue = 0;
      setInterval(() => {
        if (!g) return;
        hue = (hue + 10) % 360;
        g.fillStyle = `hsl(${hue} 60% 40%)`;
        g.fillRect(0, 0, canvas.width, canvas.height);
      }, 100);
      return canvas.captureStream(10);
    };
  });
}

export async function readMedia(page: Page): Promise<MediaSnapshot> {
  return page.evaluate(async () => {
    const state = (globalThis as ProbeWindow).__mezaE2EMedia;
    if (!state)
      throw new Error('installMediaProbe was not called on this page');
    const inboundAudio = {
      packetsReceived: 0,
      bytesReceived: 0,
      totalSamplesReceived: 0,
      concealedSamples: 0,
      totalAudioEnergy: 0,
    };
    let outboundAudioPacketsSent = 0;
    let capturedAudioEnergy = 0;
    const open = state.pcs.filter((pc) => pc.connectionState !== 'closed');
    for (const pc of open) {
      const report = await pc.getStats();
      report.forEach((stat) => {
        if (stat.kind !== 'audio') return;
        if (stat.type === 'inbound-rtp') {
          inboundAudio.packetsReceived += stat.packetsReceived ?? 0;
          inboundAudio.bytesReceived += stat.bytesReceived ?? 0;
          inboundAudio.totalSamplesReceived += stat.totalSamplesReceived ?? 0;
          inboundAudio.concealedSamples += stat.concealedSamples ?? 0;
          inboundAudio.totalAudioEnergy += stat.totalAudioEnergy ?? 0;
        } else if (stat.type === 'outbound-rtp') {
          outboundAudioPacketsSent += stat.packetsSent ?? 0;
        } else if (stat.type === 'media-source') {
          capturedAudioEnergy += stat.totalAudioEnergy ?? 0;
        }
      });
    }
    return {
      openPeerConnections: open.length,
      encodedStreams: {
        sender: [...state.encodedStreams.sender],
        receiver: [...state.encodedStreams.receiver],
      },
      inboundAudio,
      outboundAudioPacketsSent,
      capturedAudioEnergy,
    };
  });
}

/**
 * Listen to the decoded remote audio tracks for `ms` and return the loudest
 * RMS seen. This is the audio after LiveKit's decrypt transform and the Opus
 * decoder, sampled the way a page would play it, through Web Audio.
 */
export async function measureRemoteAudio(
  page: Page,
  ms: number,
): Promise<{ tracks: number; peakRms: number }> {
  return page.evaluate(async (duration) => {
    const state = (globalThis as ProbeWindow).__mezaE2EMedia;
    if (!state)
      throw new Error('installMediaProbe was not called on this page');
    const tracks = state.pcs
      .filter((pc) => pc.connectionState !== 'closed')
      .flatMap((pc) => pc.getReceivers())
      .map((r) => r.track)
      .filter((t) => t.kind === 'audio' && t.readyState === 'live');
    if (tracks.length === 0) return { tracks: 0, peakRms: 0 };

    const ctx = new AudioContext();
    await ctx.resume();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    for (const track of tracks) {
      ctx.createMediaStreamSource(new MediaStream([track])).connect(analyser);
    }
    const buf = new Float32Array(analyser.fftSize);
    let peakRms = 0;
    const end = performance.now() + duration;
    while (performance.now() < end) {
      await new Promise((r) => setTimeout(r, 50));
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      peakRms = Math.max(peakRms, Math.sqrt(sum / buf.length));
    }
    await ctx.close();
    return { tracks: tracks.length, peakRms };
  }, ms);
}

/** What changed in the inbound audio between two snapshots. */
export function inboundDelta(
  before: MediaSnapshot,
  after: MediaSnapshot,
): InboundAudio {
  const a = before.inboundAudio;
  const b = after.inboundAudio;
  return {
    packetsReceived: b.packetsReceived - a.packetsReceived,
    bytesReceived: b.bytesReceived - a.bytesReceived,
    totalSamplesReceived: b.totalSamplesReceived - a.totalSamplesReceived,
    concealedSamples: b.concealedSamples - a.concealedSamples,
    totalAudioEnergy: b.totalAudioEnergy - a.totalAudioEnergy,
  };
}
