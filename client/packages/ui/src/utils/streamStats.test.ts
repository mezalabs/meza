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
