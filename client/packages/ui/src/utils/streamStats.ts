/**
 * Screen share diagnostics: samples WebRTC stats for the local screen share
 * (and any screen shares being watched) twice, and reports rates over the
 * window. Built for "my stream is choppy" reports: it answers whether the
 * encoder is hardware or software, what limits it (cpu or bandwidth), and
 * whether frames are lost at capture, encode, network or decode.
 */
import type { Room } from 'livekit-client';
import { Track } from 'livekit-client';

/** One stats entry, as a plain object (RTCStats plus its typed fields). */
export type StatsEntry = { id: string; type: string; [key: string]: unknown };

export const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const str = (v: unknown): string | undefined =>
  typeof v === 'string' ? v : undefined;
const round = (v: number | undefined, digits = 1): number | undefined =>
  v === undefined ? undefined : Number(v.toFixed(digits));

/**
 * Change in a counter between two samples. Undefined if it went down:
 * changing a live track's contentHint restarts the sender's counters.
 */
function delta(
  before: StatsEntry | undefined,
  after: StatsEntry,
  key: string,
): number | undefined {
  const a = num(after[key]);
  const b = num(before?.[key]);
  return a === undefined || b === undefined || a < b ? undefined : a - b;
}

/** Per-second rate of a counter between two samples. */
function rate(
  before: StatsEntry | undefined,
  after: StatsEntry,
  key: string,
  seconds: number,
): number | undefined {
  const d = delta(before, after, key);
  return d === undefined || seconds <= 0 ? undefined : d / seconds;
}

/** Average of `timeKey` (seconds) per unit of `countKey`, in ms, over the window. */
function msPer(
  before: StatsEntry | undefined,
  after: StatsEntry,
  timeKey: string,
  countKey: string,
): number | undefined {
  const dt = (num(after[timeKey]) ?? 0) - (num(before?.[timeKey]) ?? 0);
  const dn = (num(after[countKey]) ?? 0) - (num(before?.[countKey]) ?? 0);
  if (!before || dn <= 0 || dt < 0) return undefined;
  return (dt / dn) * 1000;
}

function codecOf(
  entry: StatsEntry,
  byId: Map<string, StatsEntry>,
): string | undefined {
  const codecId = str(entry.codecId);
  return codecId ? str(byId.get(codecId)?.mimeType) : undefined;
}

export interface OutboundLayerSummary {
  rid?: string;
  /** False while the layer is switched off. */
  active?: boolean;
  codec?: string;
  /** The negotiated parameters: profile, and any start-bitrate hint. */
  codecParameters?: string;
  encoderImplementation?: string;
  powerEfficientEncoder?: boolean;
  scalabilityMode?: string;
  frameWidth?: number;
  frameHeight?: number;
  encodedFps?: number;
  sentFps?: number;
  avgEncodeMs?: number;
  bitrateKbps?: number;
  targetBitrateKbps?: number;
  /**
   * Average quantizer. The scale is the codec's: 0-127 for VP8, 0-51 for
   * H.264. Near the top means far too few bits for the picture.
   */
  avgQp?: number;
  avgFrameBytes?: number;
  qualityLimitationReason?: string;
  /** Seconds spent in each limitation state during the window. */
  qualityLimitationWindow?: Record<string, number>;
  qualityLimitationResolutionChanges?: number;
  /** During the window, like the counts below. */
  framesEncoded?: number;
  keyFrames?: number;
  /** Frames over 2.5 times the size the bitrate allows for on average. */
  hugeFrames?: number;
  nacks?: number;
  /** Key frames viewers asked for, as PLI and as FIR. */
  plis?: number;
  firs?: number;
  /** The same since the share, or its last sharp/smooth switch, started. */
  total?: Record<string, number | undefined>;
  retransmittedKbps?: number;
}

export interface OutboundSummary {
  /** Frames per second the capturer delivered (media-source). */
  captureFps?: number;
  captureWidth?: number;
  captureHeight?: number;
  layers: OutboundLayerSummary[];
  roundTripMs?: number;
  remoteFractionLost?: number;
  remoteJitterMs?: number;
  availableOutgoingKbps?: number;
  /** How media reaches the server: 'udp', or 'tcp'/'tls' (much slower). */
  transport?: string;
  /** 'relay' means through a TURN server. */
  candidateType?: string;
}

export interface InboundSummary {
  codec?: string;
  decoderImplementation?: string;
  powerEfficientDecoder?: boolean;
  frameWidth?: number;
  frameHeight?: number;
  receivedFps?: number;
  decodedFps?: number;
  droppedFps?: number;
  avgDecodeMs?: number;
  /** Freezes (and seconds frozen) during the window. */
  freezes?: number;
  frozenSeconds?: number;
  avgJitterBufferMs?: number;
  packetsLostPerSec?: number;
  bitrateKbps?: number;
  pliCount?: number;
}

/**
 * The names LiveKit gives simulcast layers, lowest first, whatever the codec.
 * Two layers are q and h, so the main one is the last of those present.
 */
const RIDS = ['q', 'h', 'f'];
const rank = (l: OutboundLayerSummary) => RIDS.indexOf(l.rid ?? '');

/** Summarize the outbound side of one sender from two samples `seconds` apart. */
export function summarizeOutbound(
  before: StatsEntry[],
  after: StatsEntry[],
  seconds: number,
): OutboundSummary {
  const beforeById = new Map(before.map((e) => [e.id, e]));
  const afterById = new Map(after.map((e) => [e.id, e]));
  const summary: OutboundSummary = { layers: [] };

  for (const e of after) {
    const prev = beforeById.get(e.id);
    switch (e.type) {
      case 'media-source': {
        if (e.kind !== 'video') break;
        // `frames` is the cumulative counter; framesPerSecond is a snapshot.
        summary.captureFps = round(
          rate(prev, e, 'frames', seconds) ?? num(e.framesPerSecond),
        );
        summary.captureWidth = num(e.width);
        summary.captureHeight = num(e.height);
        break;
      }
      case 'outbound-rtp': {
        if (e.kind !== 'video') break;
        const limitation: Record<string, number> = {};
        const now = e.qualityLimitationDurations as
          | Record<string, number>
          | undefined;
        const then = prev?.qualityLimitationDurations as
          | Record<string, number>
          | undefined;
        if (now) {
          for (const [k, v] of Object.entries(now)) {
            const d = v - (then?.[k] ?? 0);
            if (d > 0) limitation[k] = Number(d.toFixed(2));
          }
        }
        const bytesRate = rate(prev, e, 'bytesSent', seconds);
        const rtxRate = rate(prev, e, 'retransmittedBytesSent', seconds);
        const frames = delta(prev, e, 'framesEncoded');
        const perFrame = (key: string): number | undefined => {
          const d = delta(prev, e, key);
          return d === undefined || !frames ? undefined : d / frames;
        };
        summary.layers.push({
          rid: str(e.rid),
          active: typeof e.active === 'boolean' ? e.active : undefined,
          codec: codecOf(e, afterById),
          codecParameters: str(
            afterById.get(str(e.codecId) ?? '')?.sdpFmtpLine,
          ),
          encoderImplementation: str(e.encoderImplementation),
          powerEfficientEncoder:
            typeof e.powerEfficientEncoder === 'boolean'
              ? e.powerEfficientEncoder
              : undefined,
          scalabilityMode: str(e.scalabilityMode),
          frameWidth: num(e.frameWidth),
          frameHeight: num(e.frameHeight),
          encodedFps: round(rate(prev, e, 'framesEncoded', seconds)),
          sentFps: round(rate(prev, e, 'framesSent', seconds)),
          avgEncodeMs: round(
            msPer(prev, e, 'totalEncodeTime', 'framesEncoded'),
            2,
          ),
          bitrateKbps: round(
            bytesRate === undefined ? undefined : (bytesRate * 8) / 1000,
            0,
          ),
          targetBitrateKbps: round(
            num(e.targetBitrate) === undefined
              ? undefined
              : (num(e.targetBitrate) as number) / 1000,
            0,
          ),
          avgQp: round(perFrame('qpSum'), 0),
          avgFrameBytes: round(perFrame('bytesSent'), 0),
          qualityLimitationReason: str(e.qualityLimitationReason),
          qualityLimitationWindow: prev ? limitation : undefined,
          qualityLimitationResolutionChanges: num(
            e.qualityLimitationResolutionChanges,
          ),
          framesEncoded: frames,
          keyFrames: delta(prev, e, 'keyFramesEncoded'),
          hugeFrames: delta(prev, e, 'hugeFramesSent'),
          nacks: delta(prev, e, 'nackCount'),
          plis: delta(prev, e, 'pliCount'),
          firs: delta(prev, e, 'firCount'),
          total: {
            framesEncoded: num(e.framesEncoded),
            keyFrames: num(e.keyFramesEncoded),
            hugeFrames: num(e.hugeFramesSent),
            nacks: num(e.nackCount),
            plis: num(e.pliCount),
            firs: num(e.firCount),
          },
          retransmittedKbps: round(
            rtxRate === undefined ? undefined : (rtxRate * 8) / 1000,
            0,
          ),
        });
        break;
      }
      case 'remote-inbound-rtp': {
        if (e.kind !== 'video') break;
        const rtt = num(e.roundTripTime);
        const jitter = num(e.jitter);
        summary.roundTripMs = round(
          rtt === undefined ? undefined : rtt * 1000,
          0,
        );
        summary.remoteFractionLost = round(num(e.fractionLost), 3);
        summary.remoteJitterMs = round(
          jitter === undefined ? undefined : jitter * 1000,
          1,
        );
        break;
      }
      case 'candidate-pair': {
        if (e.nominated !== true || e.state !== 'succeeded') break;
        const out = num(e.availableOutgoingBitrate);
        if (out !== undefined)
          summary.availableOutgoingKbps = round(out / 1000, 0);
        const local = afterById.get(str(e.localCandidateId) ?? '');
        summary.transport = str(local?.relayProtocol) ?? str(local?.protocol);
        summary.candidateType = str(local?.candidateType);
        break;
      }
    }
  }
  // Main layer first, by name: scaled down, it can be narrower than the next.
  // One that is off goes last.
  summary.layers.sort(
    (a, b) =>
      Number(a.active === false) - Number(b.active === false) ||
      rank(b) - rank(a),
  );
  return summary;
}

/** Summarize one receiver from two samples `seconds` apart. */
export function summarizeInbound(
  before: StatsEntry[],
  after: StatsEntry[],
  seconds: number,
): InboundSummary | undefined {
  const beforeById = new Map(before.map((e) => [e.id, e]));
  const afterById = new Map(after.map((e) => [e.id, e]));
  const e = after.find((s) => s.type === 'inbound-rtp' && s.kind === 'video');
  if (!e) return undefined;
  const prev = beforeById.get(e.id);
  const bytesRate = rate(prev, e, 'bytesReceived', seconds);
  const jbDelay = num(e.jitterBufferDelay);
  const jbPrev = num(prev?.jitterBufferDelay) ?? 0;
  const jbCount = num(e.jitterBufferEmittedCount);
  const jbCountPrev = num(prev?.jitterBufferEmittedCount) ?? 0;

  return {
    codec: codecOf(e, afterById),
    decoderImplementation: str(e.decoderImplementation),
    powerEfficientDecoder:
      typeof e.powerEfficientDecoder === 'boolean'
        ? e.powerEfficientDecoder
        : undefined,
    frameWidth: num(e.frameWidth),
    frameHeight: num(e.frameHeight),
    receivedFps: round(rate(prev, e, 'framesReceived', seconds)),
    decodedFps: round(rate(prev, e, 'framesDecoded', seconds)),
    droppedFps: round(rate(prev, e, 'framesDropped', seconds)),
    avgDecodeMs: round(msPer(prev, e, 'totalDecodeTime', 'framesDecoded'), 2),
    freezes: delta(prev, e, 'freezeCount'),
    frozenSeconds: round(delta(prev, e, 'totalFreezesDuration'), 2),
    avgJitterBufferMs:
      prev && jbDelay !== undefined && jbCount !== undefined
        ? round(
            jbCount > jbCountPrev
              ? ((jbDelay - jbPrev) / (jbCount - jbCountPrev)) * 1000
              : undefined,
            0,
          )
        : undefined,
    packetsLostPerSec: round(rate(prev, e, 'packetsLost', seconds), 2),
    bitrateKbps: round(
      bytesRate === undefined ? undefined : (bytesRate * 8) / 1000,
      0,
    ),
    pliCount: num(e.pliCount),
  };
}

export function toEntries(report: RTCStatsReport | undefined): StatsEntry[] {
  const out: StatsEntry[] = [];
  report?.forEach((s) => {
    out.push({ ...(s as StatsEntry) });
  });
  return out;
}

export interface StreamStatsReport {
  collectedAt: string;
  windowSeconds: number;
  userAgent: string;
  hardwareConcurrency?: number;
  settings: Record<string, unknown>;
  e2eeEnabled: boolean;
  documentVisibility: string;
  outbound?: OutboundSummary;
  inbound: Array<{ participant: string } & InboundSummary>;
}

const DEFAULT_WINDOW_MS = 5000;

/**
 * Sample the room's screen share stats twice, `windowMs` apart, and return a
 * report suitable for pasting into a bug report.
 */
export async function collectStreamStats(
  room: Room,
  settings: Record<string, unknown>,
  windowMs = DEFAULT_WINDOW_MS,
): Promise<StreamStatsReport> {
  const localTrack = room.localParticipant.getTrackPublication(
    Track.Source.ScreenShare,
  )?.track;
  const remotes = [...room.remoteParticipants.values()].flatMap((p) => {
    const t = p.getTrackPublication(Track.Source.ScreenShare)?.track;
    return t ? [{ participant: p.identity, track: t }] : [];
  });

  const sample = async () => ({
    local: toEntries(await localTrack?.getRTCStatsReport()),
    remote: await Promise.all(
      remotes.map(async (r) => toEntries(await r.track.getRTCStatsReport())),
    ),
    at: performance.now(),
  });

  const first = await sample();
  await new Promise((resolve) => setTimeout(resolve, windowMs));
  const second = await sample();
  const seconds = (second.at - first.at) / 1000;

  return {
    collectedAt: new Date().toISOString(),
    windowSeconds: Number(seconds.toFixed(2)),
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency,
    settings,
    e2eeEnabled: room.isE2EEEnabled,
    documentVisibility: document.visibilityState,
    outbound: localTrack
      ? summarizeOutbound(first.local, second.local, seconds)
      : undefined,
    inbound: remotes.flatMap((r, i) => {
      const s = summarizeInbound(first.remote[i], second.remote[i], seconds);
      return s ? [{ participant: r.participant, ...s }] : [];
    }),
  };
}
