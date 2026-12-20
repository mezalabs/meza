import { describe, expect, it } from 'vitest';
import {
  type StatsEntry,
  summarizeInbound,
  summarizeOutbound,
} from './streamStats.ts';

const codec: StatsEntry = { id: 'C1', type: 'codec', mimeType: 'video/H264' };

describe('summarizeOutbound', () => {
  const before: StatsEntry[] = [
    codec,
    { id: 'MS', type: 'media-source', kind: 'video', frames: 100 },
    {
      id: 'OT',
      type: 'outbound-rtp',
      kind: 'video',
      codecId: 'C1',
      framesEncoded: 100,
      framesSent: 100,
      totalEncodeTime: 1,
      bytesSent: 1_000_000,
      qualityLimitationDurations: { none: 10, cpu: 2, bandwidth: 0, other: 0 },
    },
  ];
  const after: StatsEntry[] = [
    codec,
    {
      id: 'MS',
      type: 'media-source',
      kind: 'video',
      frames: 400,
      width: 1920,
      height: 1080,
    },
    {
      id: 'OT',
      type: 'outbound-rtp',
      kind: 'video',
      codecId: 'C1',
      encoderImplementation: 'MediaFoundationVideoEncodeAccelerator',
      powerEfficientEncoder: true,
      frameWidth: 1920,
      frameHeight: 1080,
      framesEncoded: 340,
      framesSent: 340,
      totalEncodeTime: 2.2,
      bytesSent: 4_125_000,
      targetBitrate: 5_000_000,
      qualityLimitationReason: 'cpu',
      qualityLimitationDurations: { none: 16, cpu: 6, bandwidth: 0, other: 0 },
    },
    {
      id: 'RI',
      type: 'remote-inbound-rtp',
      kind: 'video',
      roundTripTime: 0.042,
      fractionLost: 0.01,
      jitter: 0.003,
    },
    {
      id: 'CP',
      type: 'candidate-pair',
      nominated: true,
      state: 'succeeded',
      availableOutgoingBitrate: 9_000_000,
    },
  ];

  it('reports rates over the window', () => {
    const s = summarizeOutbound(before, after, 10);
    expect(s.captureFps).toBe(30);
    expect(s.captureWidth).toBe(1920);
    expect(s.roundTripMs).toBe(42);
    expect(s.availableOutgoingKbps).toBe(9000);
    expect(s.layers).toHaveLength(1);
    const [layer] = s.layers;
    expect(layer.codec).toBe('video/H264');
    expect(layer.encoderImplementation).toBe(
      'MediaFoundationVideoEncodeAccelerator',
    );
    expect(layer.encodedFps).toBe(24);
    expect(layer.avgEncodeMs).toBe(5);
    expect(layer.bitrateKbps).toBe(2500);
    expect(layer.targetBitrateKbps).toBe(5000);
    expect(layer.qualityLimitationWindow).toEqual({ none: 6, cpu: 4 });
  });

  it('handles a first sample with no previous entry', () => {
    const s = summarizeOutbound([], after, 10);
    expect(s.layers[0].encodedFps).toBeUndefined();
    expect(s.layers[0].qualityLimitationWindow).toBeUndefined();
  });
});

describe('summarizeOutbound, encoder detail', () => {
  const layer = (over: Partial<StatsEntry>): StatsEntry => ({
    id: 'OT',
    type: 'outbound-rtp',
    kind: 'video',
    active: true,
    frameWidth: 1920,
    framesEncoded: 100,
    bytesSent: 100_000,
    qpSum: 5_000,
    ...over,
  });

  it('reports quantizer and size per frame', () => {
    const { layers } = summarizeOutbound(
      [layer({})],
      [layer({ framesEncoded: 110, bytesSent: 300_000, qpSum: 6_060 })],
      1,
    );
    expect(layers[0]).toMatchObject({ avgQp: 106, avgFrameBytes: 20_000 });
  });

  it('gives no rates when the counters restarted', () => {
    const { layers } = summarizeOutbound(
      [layer({})],
      [layer({ framesEncoded: 5, bytesSent: 9_000, qpSum: 300 })],
      1,
    );
    expect(layers[0].encodedFps).toBeUndefined();
    expect(layers[0].bitrateKbps).toBeUndefined();
    expect(layers[0].avgQp).toBeUndefined();
  });

  it('puts a layer that is off last, whatever size it last had', () => {
    const { layers } = summarizeOutbound(
      [],
      [
        layer({ id: 'q', rid: 'q', active: false, frameWidth: 960 }),
        layer({ id: 'h', rid: 'h', frameWidth: 640 }),
      ],
      1,
    );
    expect(layers.map((l) => l.rid)).toEqual(['h', 'q']);
  });

  it.each([
    // A 500x1080 window at 1/1.5, beside a small layer of 360x778.
    { q: 360, h: 333 },
    { q: 360, h: 720, f: 333 },
  ])('puts the main layer first by name, not size: %o', (widths) => {
    const { layers } = summarizeOutbound(
      [],
      Object.entries(widths).map(([rid, frameWidth]) =>
        layer({ id: rid, rid, frameWidth }),
      ),
      1,
    );
    expect(layers.map((l) => l.rid)).toEqual(Object.keys(widths).reverse());
  });

  it('reports how media reaches the server', () => {
    const summary = summarizeOutbound(
      [],
      [
        {
          id: 'L',
          type: 'local-candidate',
          protocol: 'udp',
          relayProtocol: 'tls',
          candidateType: 'relay',
        },
        {
          id: 'CP',
          type: 'candidate-pair',
          nominated: true,
          state: 'succeeded',
          localCandidateId: 'L',
        },
      ],
      1,
    );
    expect(summary).toMatchObject({ transport: 'tls', candidateType: 'relay' });
  });
});

describe('summarizeInbound', () => {
  it('reports decode rates, drops and freezes', () => {
    const before: StatsEntry[] = [
      {
        id: 'IT',
        type: 'inbound-rtp',
        kind: 'video',
        framesReceived: 0,
        framesDecoded: 0,
        framesDropped: 0,
        totalDecodeTime: 0,
        freezeCount: 1,
        totalFreezesDuration: 0.5,
        jitterBufferDelay: 0,
        jitterBufferEmittedCount: 0,
        packetsLost: 0,
        bytesReceived: 0,
      },
    ];
    const after: StatsEntry[] = [
      codec,
      {
        id: 'IT',
        type: 'inbound-rtp',
        kind: 'video',
        codecId: 'C1',
        decoderImplementation: 'D3D11VideoDecoder',
        framesReceived: 300,
        framesDecoded: 290,
        framesDropped: 10,
        totalDecodeTime: 0.58,
        freezeCount: 3,
        totalFreezesDuration: 1.5,
        jitterBufferDelay: 14.5,
        jitterBufferEmittedCount: 290,
        packetsLost: 5,
        bytesReceived: 6_250_000,
      },
    ];
    const s = summarizeInbound(before, after, 10);
    expect(s).toMatchObject({
      codec: 'video/H264',
      decoderImplementation: 'D3D11VideoDecoder',
      receivedFps: 30,
      decodedFps: 29,
      droppedFps: 1,
      avgDecodeMs: 2,
      freezes: 2,
      frozenSeconds: 1,
      avgJitterBufferMs: 50,
      packetsLostPerSec: 0.5,
      bitrateKbps: 5000,
    });
  });

  it('returns undefined without a video receiver', () => {
    expect(summarizeInbound([], [codec], 5)).toBeUndefined();
  });
});
