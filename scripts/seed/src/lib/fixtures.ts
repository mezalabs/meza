/**
 * Test files for the seed's attachments, emoji and avatars.
 *
 * Everything is generated here except one short video: images are PNGs drawn
 * pixel by pixel, the MP3 is silent MPEG frames, the PDF is a hand-written
 * one-page document. The video, fixtures/clip.mp4 (about 5 KB, 2 s, no
 * sound), was made with:
 *
 *   ffmpeg -f lavfi -i testsrc=size=160x120:rate=10:duration=2 \
 *     -c:v libx264 -profile:v baseline -pix_fmt yuv420p -crf 38 \
 *     -movflags +faststart -map_metadata -1 -fflags +bitexact \
 *     -flags:v +bitexact clip.mp4
 */

import { readFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';

type Rgba = [number, number, number, number];

// --- PNG ---------------------------------------------------------------------

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** An 8-bit RGBA PNG whose pixels come from `pixel(x, y)`. */
export function drawPng(
  width: number,
  height: number,
  pixel: (x: number, y: number) => Rgba,
): Uint8Array {
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 4); // filter byte 0 (None) starts each row
    for (let x = 0; x < width; x++) raw.set(pixel(x, y), row + 1 + x * 4);
  }
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr.set([8, 6, 0, 0, 0], 8); // depth 8, RGBA, deflate, no filter, no interlace
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', new Uint8Array(deflateSync(raw))),
    pngChunk('IEND', new Uint8Array()),
  ];
  return concat(parts);
}

/** A diagonal two-colour gradient with a light disc in the middle. */
export function gradientPng(
  width: number,
  height: number,
  from: [number, number, number],
  to: [number, number, number],
): Uint8Array {
  const r = Math.min(width, height) / 4;
  return drawPng(width, height, (x, y) => {
    const t = (x / width + y / height) / 2;
    const dx = x - width / 2;
    const dy = y - height / 2;
    if (dx * dx + dy * dy < r * r) return [250, 250, 250, 255];
    return [
      Math.round(from[0] + (to[0] - from[0]) * t),
      Math.round(from[1] + (to[1] - from[1]) * t),
      Math.round(from[2] + (to[2] - from[2]) * t),
      255,
    ];
  });
}

/** A round, transparent-cornered emoji face in `color`. */
export function emojiPng(color: [number, number, number], mark: 'smile' | 'check' | 'heart'): Uint8Array {
  const n = 64;
  return drawPng(n, n, (x, y) => {
    const cx = x - 31.5;
    const cy = y - 31.5;
    if (cx * cx + cy * cy > 30 * 30) return [0, 0, 0, 0];
    const dark: Rgba = [30, 30, 30, 255];
    if (mark === 'smile') {
      const eye = (ex: number) => (x - ex) ** 2 + (y - 24) ** 2 < 16;
      const mouth = cy > 6 && cy < 14 && Math.abs(cx * cx + cy * cy - 196) < 40;
      if (eye(22) || eye(41) || mouth) return dark;
    } else if (mark === 'check') {
      const onLine = (x0: number, y0: number, x1: number, y1: number) => {
        const len = Math.hypot(x1 - x0, y1 - y0);
        const t = ((x - x0) * (x1 - x0) + (y - y0) * (y1 - y0)) / (len * len);
        if (t < 0 || t > 1) return false;
        return Math.hypot(x - (x0 + t * (x1 - x0)), y - (y0 + t * (y1 - y0))) < 4;
      };
      if (onLine(18, 33, 28, 44) || onLine(28, 44, 47, 21)) return [255, 255, 255, 255];
    } else {
      // A heart: two discs over a triangle.
      const inDisc = (ex: number) => (x - ex) ** 2 + (y - 26) ** 2 < 81;
      const inTri = y >= 26 && y <= 48 && Math.abs(x - 31.5) <= (48 - y) * 0.85;
      if (inDisc(24) || inDisc(39) || inTri) return [255, 255, 255, 255];
    }
    return [color[0], color[1], color[2], 255];
  });
}

/** The PNG drawn in place of logo.svg's thumbnail (its shapes, rasterized). */
export function svgThumbPng(): Uint8Array {
  return drawPng(120, 120, (x, y) => {
    if ((x - 60) ** 2 + (y - 60) ** 2 < 50 * 50) {
      if (x >= 40 && x < 80 && y >= 40 && y < 80) return [255, 255, 255, 255];
      return [91, 101, 232, 255];
    }
    return [0, 0, 0, 0];
  });
}

// --- Audio ---------------------------------------------------------------------

/**
 * Silent MP3: MPEG-1 Layer III, 32 kbit/s, 44.1 kHz, mono. A frame whose side
 * information is all zero carries no samples, which decoders play as silence.
 */
export function silentMp3(seconds: number): Uint8Array {
  const frameLen = Math.floor((144 * 32000) / 44100); // 104 bytes, no padding
  const frames = Math.ceil((seconds * 44100) / 1152);
  const out = new Uint8Array(frameLen * frames);
  for (let i = 0; i < frames; i++) out.set([0xff, 0xfb, 0x10, 0xc0], i * frameLen);
  return out;
}

// --- Documents ---------------------------------------------------------------

/** A one-page PDF with a title and a line of text. */
export function smallPdf(title: string, line: string): Uint8Array {
  const esc = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const stream = `BT /F1 24 Tf 72 720 Td (${esc(title)}) Tj ET\nBT /F1 12 Tf 72 690 Td (${esc(line)}) Tj ET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) pdf += `${String(o).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

export const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120">
  <title>Meza seed logo</title>
  <circle cx="60" cy="60" r="50" fill="#5b65e8"/>
  <rect x="40" y="40" width="40" height="40" fill="#ffffff"/>
</svg>
`;

/** A Windows executable header and DOS stub: enough to look like a PE file. */
export function fakeExe(): Uint8Array {
  const out = new Uint8Array(512);
  out.set([0x4d, 0x5a, 0x90, 0x00, 0x03], 0); // "MZ"
  new DataView(out.buffer).setUint32(0x3c, 0x80, true); // e_lfanew
  out.set(new TextEncoder().encode('This program cannot be run in DOS mode.\r\r\n$'), 0x4e);
  out.set([0x50, 0x45, 0x00, 0x00], 0x80); // "PE\0\0"
  return out;
}

/**
 * A plain-text server log a little over `bytes` long, with ANSI colours on
 * the level, as real logs often have.
 */
export function bigLog(bytes: number): Uint8Array {
  const levels = [
    ['\x1b[32mINFO\x1b[0m ', 'request served'],
    ['\x1b[32mINFO\x1b[0m ', 'cache hit'],
    ['\x1b[33mWARN\x1b[0m ', 'slow query, took 412ms'],
    ['\x1b[36mDEBUG\x1b[0m', 'websocket heartbeat'],
    ['\x1b[31mERROR\x1b[0m', 'upstream timed out after 30s'],
  ] as const;
  const start = Date.UTC(2026, 0, 1);
  const lines: string[] = [];
  let size = 0;
  for (let i = 0; size < bytes; i++) {
    const [level, text] = levels[i % 7 === 6 ? 4 : i % 4];
    const ts = new Date(start + i * 137).toISOString();
    const line = `${ts} ${level} [chat] req_id=${(i * 2654435761 >>> 0).toString(16).padStart(8, '0')} ${text} channel=01SEED000CH1GENERAL0000000 latency_ms=${(i * 7) % 900}\n`;
    lines.push(line);
    size += line.length;
  }
  return new TextEncoder().encode(lines.join(''));
}

const enc = (s: string) => new TextEncoder().encode(s);

export const TEXT_FILES = {
  'useDebounce.ts': enc(`import { useEffect, useState } from 'react';

/** The value, once it has stopped changing for \`delayMs\`. */
export function useDebounce<T>(value: T, delayMs = 250): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setSettled(value), delayMs);
    return () => clearTimeout(id);
  }, [value, delayMs]);
  return settled;
}
`),
  'ratelimit.go': enc(`package ratelimit

import (
	"sync"
	"time"
)

// Bucket is a token bucket refilled at a fixed rate.
type Bucket struct {
	mu       sync.Mutex
	tokens   float64
	capacity float64
	rate     float64 // tokens per second
	last     time.Time
}

func New(capacity, rate float64) *Bucket {
	return &Bucket{tokens: capacity, capacity: capacity, rate: rate, last: time.Now()}
}

// Allow takes a token if one is left.
func (b *Bucket) Allow() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now()
	b.tokens = min(b.capacity, b.tokens+now.Sub(b.last).Seconds()*b.rate)
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}
`),
  'summarize.py': enc(`"""Summarize a JSON lines log by level."""
from collections import Counter
import json
import sys


def main(path: str) -> None:
    counts: Counter[str] = Counter()
    with open(path, encoding="utf-8") as f:
        for line in f:
            counts[json.loads(line).get("level", "unknown")] += 1
    for level, n in counts.most_common():
        print(f"{level:>8} {n}")


if __name__ == "__main__":
    main(sys.argv[1])
`),
  'deploy.sh': enc(`#!/usr/bin/env bash
# Build and restart the chat service. Shown in the viewer, never run.
set -euo pipefail

cd "$(dirname "$0")/server"
go build -o bin/chat ./cmd/chat
sudo systemctl restart meza-chat
echo "chat restarted"
`),
  'README.md': enc(`# Release notes

Seed data for **Meza Dev**. This file checks the Markdown preview.

## What's new

- Custom emoji in messages and reactions
- Previews for *code*, logs, JSON, video, audio, SVG and PDF
- Spoilered images

| Area | Status |
|------|--------|
| Web | ✅ shipped |
| Mobile | 🚧 in review |

\`\`\`ts
const greeting = 'hello from the seed';
\`\`\`

> Links like [the docs](https://example.com/docs) open in the browser.
`),
  'config.json': enc(
    `${JSON.stringify(
      {
        name: 'meza-seed',
        version: 3,
        features: { emoji: true, previews: ['code', 'markdown', 'json', 'pdf'], spoilers: true },
        limits: { attachments: 10, uploadMb: 50 },
        owners: ['alice', 'bob'],
      },
      null,
      0,
    )}\n`,
  ),
};

export function mp4Clip(): Uint8Array {
  return new Uint8Array(readFileSync(new URL('../../fixtures/clip.mp4', import.meta.url)));
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
