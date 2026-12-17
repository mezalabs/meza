import { describe, expect, it } from 'vitest';
import {
  MAX_FILENAME_LENGTH,
  sanitizeFilename,
  stripInvisibleControls,
  truncateCodePoints,
} from './safeText.ts';

const ch = (...cps: number[]) => String.fromCodePoint(...cps);
const RLO = ch(0x202e);
const ZWJ = ch(0x200d);
const ZWNJ = ch(0x200c);

describe('sanitizeFilename', () => {
  it('removes a right-to-left override, so the real extension shows', () => {
    // Displays as "invoiceexe.pdf".
    const out = sanitizeFilename(`invoice${RLO}fdp.exe`);
    expect(out).toBe('invoicefdp.exe');
    expect(out.endsWith('.exe')).toBe(true);
  });

  it('removes every bidi embedding, override and isolate', () => {
    const bidi = [
      0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
      0x200e, 0x200f, 0x061c,
    ];
    for (const cp of bidi)
      expect(sanitizeFilename(`a${ch(cp)}b.txt`)).toBe('ab.txt');
  });

  it('removes zero-width characters', () => {
    for (const cp of [0x200b, 0x2060, 0xfeff, 0x00ad])
      expect(sanitizeFilename(`re${ch(cp)}port.pdf`)).toBe('report.pdf');
    // Joiners outside the text that needs them, as in a hidden extension.
    expect(sanitizeFilename(`setup.e${ZWJ}xe`)).toBe('setup.exe');
    expect(sanitizeFilename(`notes${ZWNJ}.exe`)).toBe('notes.exe');
  });

  it('removes C0 and C1 controls and line separators', () => {
    expect(sanitizeFilename(`a${ch(0x07)}b${ch(0x9f)}c${ch(0x2028)}.txt`)).toBe(
      'abc.txt',
    );
    expect(sanitizeFilename('two\nlines.txt')).toBe('twolines.txt');
  });

  it('leaves accents, CJK, RTL scripts and emoji untouched', () => {
    for (const name of [
      'Café résumé.pdf',
      'Zoë Ünïcödé.docx',
      '写真 2026年.jpg',
      '사진.png',
      'مستند.pdf',
      'קובץ.txt',
      'party 🎉🥳.png',
      `family ${ch(0x1f468)}${ZWJ}${ch(0x1f469)}${ZWJ}${ch(0x1f467)}.png`,
      `wave ${ch(0x1f44b, 0x1f3fd)}.gif`,
      `rainbow ${ch(0x1f3f3, 0xfe0f)}${ZWJ}${ch(0x1f308)}.png`,
      `می${ZWNJ}خواهم.txt`,
    ])
      expect(sanitizeFilename(name)).toBe(name);
  });

  it('caps the length in code points, keeping a short extension', () => {
    const out = sanitizeFilename(`${'a'.repeat(400)}.png`);
    expect(Array.from(out)).toHaveLength(MAX_FILENAME_LENGTH);
    expect(out.endsWith('.png')).toBe(true);
    const emoji = sanitizeFilename('🎉'.repeat(300));
    expect(Array.from(emoji)).toHaveLength(MAX_FILENAME_LENGTH);
    expect(emoji).toBe('🎉'.repeat(MAX_FILENAME_LENGTH));
  });

  it('never returns an empty name', () => {
    expect(sanitizeFilename(`${RLO}${ch(0x200b)}`)).toBe('file');
    expect(sanitizeFilename('   ')).toBe('file');
  });
});

describe('stripInvisibleControls', () => {
  it('is what JoinServerDialog uses for server names', () => {
    expect(stripInvisibleControls(`Meza${RLO}${ch(0x200b)} HQ`)).toBe(
      'Meza HQ',
    );
  });
});

describe('truncateCodePoints', () => {
  it('never splits a surrogate pair', () => {
    expect(truncateCodePoints('🎉🎉🎉', 2)).toBe('🎉🎉');
    expect(truncateCodePoints('abc', 5)).toBe('abc');
  });
});
