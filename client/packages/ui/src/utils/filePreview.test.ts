import { describe, expect, it } from 'vitest';
import {
  attachmentPreviewPlan,
  decodePreviewText,
  formatBytes,
  formatJson,
  PREVIEW_LIMITS,
  type PreviewPlan,
  pdfPageSize,
  pdfPreviewSupported,
  planPreview,
  safeImageMime,
  splitAttachmentsForDisplay,
  svgRasterSize,
  textView,
  truncationPoint,
} from './filePreview.ts';

const plan = (name: string, contentType = '', alt?: string) =>
  planPreview({ names: alt ? [name, alt] : [name], contentType });

const enc = (s: string) => new TextEncoder().encode(s);

describe('planPreview: exclusions', () => {
  it('never previews programs, installers, packages and disk images', () => {
    for (const name of [
      'setup.exe',
      'setup.msi',
      'game.dmg',
      'app.apk',
      'App.app',
      'tool.deb',
      'tool.rpm',
      'x.AppImage',
      'lib.dll',
      'run.jar',
      'disk.iso',
      'archive.zip',
      'notes.docm',
      'link.lnk',
      'app.hta',
      'tweak.reg',
      'go.command',
    ]) {
      expect(plan(name, 'text/plain'), name).toEqual({
        kind: 'none',
        reason: 'blocked',
      });
    }
  });

  it('never previews shortcuts that only exist to be opened', () => {
    for (const name of ['site.url', 'app.desktop', 'page.webloc']) {
      expect(plan(name).kind, name).toBe('none');
    }
  });

  it('blocks on the real extension of a double extension', () => {
    expect(plan('invoice.pdf.exe', 'application/pdf').kind).toBe('none');
    expect(plan('notes.exe.txt').kind).toBe('text');
  });

  it('blocks when either name of a renamed Space file is blocked', () => {
    expect(plan('notes.txt', 'text/plain', 'setup.exe').kind).toBe('none');
    expect(plan('setup.exe', '', 'notes.txt').kind).toBe('none');
  });
});

describe('planPreview: scripts are shown as inert text', () => {
  it.each([
    ['deploy.sh', 'code', 'bash'],
    ['build.bash', 'code', 'bash'],
    ['run.ps1', 'plain', undefined],
    ['start.bat', 'plain', undefined],
    ['start.cmd', 'plain', undefined],
    ['app.js', 'code', 'javascript'],
    ['macro.vbs', 'code', 'vbnet'],
  ])('%s', (name, mode, language) => {
    expect(plan(name, 'application/x-sh')).toEqual({
      kind: 'text',
      mode,
      language,
      script: true,
    });
  });

  it('flags a script under either name', () => {
    expect(plan('notes.txt', 'text/plain', 'run.sh')).toMatchObject({
      kind: 'text',
      script: true,
    });
  });

  it('does not flag ordinary code as a script', () => {
    expect(plan('main.py')).toMatchObject({ kind: 'text', script: false });
    expect(plan('index.mjs')).toMatchObject({ script: false });
  });
});

describe('planPreview: text', () => {
  it.each([
    ['main.ts', 'typescript'],
    ['App.tsx', 'typescript'],
    ['main.go', 'go'],
    ['app.py', 'python'],
    ['lib.rs', 'rust'],
    ['config.yaml', 'yaml'],
    ['config.yml', 'yaml'],
    ['Cargo.toml', 'ini'],
    ['query.sql', 'sql'],
    ['page.html', 'xml'],
    ['fix.patch', 'diff'],
  ])('%s is code in %s', (name, language) => {
    expect(plan(name)).toEqual({
      kind: 'text',
      mode: 'code',
      language,
      script: false,
    });
  });

  it('prefers a .ts extension over a video/mp2t type', () => {
    expect(plan('index.ts', 'video/mp2t')).toMatchObject({
      kind: 'text',
      language: 'typescript',
    });
  });

  it('picks markdown, json and plain modes', () => {
    expect(plan('README.md')).toMatchObject({ mode: 'markdown' });
    expect(plan('package.json')).toMatchObject({ mode: 'json' });
    expect(plan('server.log')).toMatchObject({ mode: 'plain' });
    expect(plan('data.csv', 'text/csv')).toMatchObject({ mode: 'plain' });
  });

  it('recognises well-known names without an extension', () => {
    expect(plan('Makefile')).toMatchObject({
      mode: 'code',
      language: 'makefile',
    });
    expect(plan('LICENSE')).toMatchObject({ mode: 'plain' });
    expect(plan('Dockerfile')).toMatchObject({ mode: 'plain' });
    expect(plan('.env')).toMatchObject({ language: 'ini' });
  });

  it('falls back to the declared type when the extension says nothing', () => {
    expect(plan('notes', 'text/plain')).toMatchObject({ mode: 'plain' });
    expect(plan('data', 'application/json')).toMatchObject({ mode: 'json' });
    expect(plan('feed', 'application/atom+xml')).toMatchObject({
      language: 'xml',
    });
    expect(plan('notes', 'text/markdown; charset=utf-8')).toMatchObject({
      mode: 'markdown',
    });
  });

  it('uses the original filename when the shown name has no extension', () => {
    expect(plan('My notes', '', 'notes.md')).toMatchObject({
      mode: 'markdown',
    });
  });
});

describe('planPreview: media', () => {
  it('shows raster images with their own type', () => {
    expect(plan('a.png', 'image/png')).toEqual({
      kind: 'image',
      mime: 'image/png',
    });
    expect(plan('a.jpg', '')).toEqual({ kind: 'image', mime: 'image/jpeg' });
  });

  it('sends SVG to its own rasterizing path, by name or type', () => {
    expect(plan('logo.svg', 'image/svg+xml').kind).toBe('svg');
    expect(plan('logo', 'image/svg+xml').kind).toBe('svg');
    expect(plan('logo.svg', '').kind).toBe('svg');
  });

  it('never keeps an active type for an image blob', () => {
    expect(plan('x.png', 'image/svg+xml').kind).toBe('svg');
    expect(plan('photo.heic', 'image/heic')).toEqual({
      kind: 'image',
      mime: 'image/webp',
    });
  });

  it('plays video and audio', () => {
    expect(plan('clip.mp4', 'video/mp4')).toEqual({
      kind: 'video',
      mime: 'video/mp4',
    });
    expect(plan('clip.mov', '')).toEqual({
      kind: 'video',
      mime: 'video/quicktime',
    });
    expect(plan('song.mp3', 'audio/mpeg')).toEqual({
      kind: 'audio',
      mime: 'audio/mpeg',
    });
    expect(plan('voice.ogg', '')).toEqual({ kind: 'audio', mime: 'audio/ogg' });
  });

  it('ignores a malformed media type', () => {
    expect(plan('clip', 'video/<script>')).toEqual({
      kind: 'none',
      reason: 'unsupported',
    });
  });

  it('leaves other binary formats to download', () => {
    for (const [name, ct] of [
      ['doc.pdf', 'application/pdf'],
      ['report.docx', ''],
      ['sheet.xlsx', ''],
      ['blob', 'application/octet-stream'],
      ['noext', ''],
    ]) {
      expect(plan(name, ct), name).toEqual({
        kind: 'none',
        reason: 'unsupported',
      });
    }
  });
});

describe('attachmentPreviewPlan', () => {
  const att = (filename: string, contentType: string, encrypted = true) => ({
    filename,
    contentType,
    encryptedKey: new Uint8Array(encrypted ? 8 : 0),
  });

  it('previews encrypted files of any supported kind', () => {
    expect(attachmentPreviewPlan(att('a.txt', 'text/plain')).kind).toBe('text');
  });

  it('keeps only images for legacy unencrypted attachments', () => {
    expect(attachmentPreviewPlan(att('a.png', 'image/png', false)).kind).toBe(
      'image',
    );
    expect(
      attachmentPreviewPlan(att('a.svg', 'image/svg+xml', false)).kind,
    ).toBe('image');
    expect(attachmentPreviewPlan(att('a.txt', 'text/plain', false)).kind).toBe(
      'none',
    );
    expect(attachmentPreviewPlan(att('a.mp4', 'video/mp4', false)).kind).toBe(
      'none',
    );
  });

  it('considers the alternate filename', () => {
    expect(
      attachmentPreviewPlan({
        ...att('renamed', ''),
        altFilename: 'orig.go',
      }),
    ).toMatchObject({ kind: 'text', language: 'go' });
  });
});

describe('splitAttachmentsForDisplay', () => {
  const att = (filename: string, contentType: string) => ({
    filename,
    contentType,
    encryptedKey: new Uint8Array(8),
  });
  const caps = { pdf: true };

  it('puts images first and keeps the rest in order', () => {
    const photo = att('photo.jpg', 'image/jpeg');
    const clip = att('clip.mp4', 'video/mp4');
    const notes = att('notes.txt', 'text/plain');
    const logo = att('logo.svg', 'image/svg+xml');
    const split = splitAttachmentsForDisplay([clip, photo, notes, logo], caps);
    expect(split.images).toEqual([photo, logo]);
    expect(split.others).toEqual([clip, notes]);
    expect(split.gallery).toEqual([photo, logo, clip, notes]);
  });

  it('shows an image-typed executable as a file, not an image', () => {
    const exe = att('screenshot.png.exe', 'image/png');
    const split = splitAttachmentsForDisplay([exe], caps);
    expect(split.images).toEqual([]);
    expect(split.others).toEqual([exe]);
    expect(split.gallery).toEqual([]);
  });
});

describe('safeImageMime', () => {
  it('keeps raster types and replaces anything else', () => {
    expect(safeImageMime('image/png')).toBe('image/png');
    expect(safeImageMime('IMAGE/JPEG; q=1')).toBe('image/jpeg');
    expect(safeImageMime('image/svg+xml')).toBe('application/octet-stream');
    expect(safeImageMime('text/html', 'image/webp')).toBe('image/webp');
  });
});

describe('decodePreviewText', () => {
  it('decodes UTF-8', () => {
    expect(decodePreviewText(enc('héllo\n'))).toEqual({
      status: 'ok',
      text: 'héllo\n',
      truncated: false,
      totalBytes: 7,
    });
  });

  it('refuses executables by their magic number', () => {
    for (const head of [
      [0x4d, 0x5a, 0x90, 0x00],
      [0x7f, 0x45, 0x4c, 0x46],
      [0xcf, 0xfa, 0xed, 0xfe],
      [0xca, 0xfe, 0xba, 0xbe],
    ]) {
      expect(decodePreviewText(new Uint8Array([...head, 0x41])).status).toBe(
        'executable',
      );
    }
  });

  it('refuses binary content with NUL bytes', () => {
    expect(decodePreviewText(new Uint8Array([0x41, 0x00, 0x42])).status).toBe(
      'binary',
    );
  });

  it('refuses non-UTF-8 bytes full of control characters', () => {
    const b = new Uint8Array(200).map((_, i) => (i % 3 === 0 ? 0x01 : 0xff));
    expect(decodePreviewText(b).status).toBe('binary');
  });

  it('reads a legacy single-byte log', () => {
    const b = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café\n" in 1252
    expect(decodePreviewText(b)).toMatchObject({
      status: 'ok',
      text: 'café\n',
    });
  });

  it('keeps ANSI colour escapes in logs', () => {
    expect(decodePreviewText(enc('\u001b[31mred\u001b[0m\n')).status).toBe(
      'ok',
    );
  });

  it('reads UTF-16 with a byte-order mark (PowerShell output)', () => {
    const le = new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]);
    expect(decodePreviewText(le)).toMatchObject({ status: 'ok', text: 'hi' });
    const be = new Uint8Array([0xfe, 0xff, 0x00, 0x68, 0x00, 0x69]);
    expect(decodePreviewText(be)).toMatchObject({ status: 'ok', text: 'hi' });
  });

  it('drops a UTF-8 byte-order mark', () => {
    const b = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
    expect(decodePreviewText(b)).toMatchObject({ text: 'a' });
  });

  it('shows only the start of text over the limit', () => {
    const limits = { textMax: 100, textTruncateTo: 40, sniffBytes: 8192 };
    const line = 'abcdefghi\n'; // 10 bytes
    const r = decodePreviewText(enc(line.repeat(20)), limits);
    expect(r).toEqual({
      status: 'ok',
      text: line.repeat(4),
      truncated: true,
      totalBytes: 200,
    });
  });

  it('shows text at exactly the limit in full', () => {
    const limits = { textMax: 100, textTruncateTo: 40, sniffBytes: 8192 };
    const r = decodePreviewText(enc('x'.repeat(100)), limits);
    expect(r).toMatchObject({ truncated: false });
  });

  it('never splits a multi-byte character when truncating', () => {
    const limits = { textMax: 10, textTruncateTo: 5, sniffBytes: 8192 };
    // "aa" + three 3-byte characters: the cut at 5 lands inside the second.
    const r = decodePreviewText(enc('aa€€€€'), limits);
    expect(r).toMatchObject({ status: 'ok', text: 'aa€', truncated: true });
  });

  it('accepts a large file whose limit cuts through a character', () => {
    const limits = { textMax: 4, textTruncateTo: 2, sniffBytes: 8192 };
    expect(decodePreviewText(enc('aaa€'), limits).status).toBe('ok');
  });
});

describe('truncationPoint', () => {
  it('ends at a line break near the limit', () => {
    const b = enc(`${'a'.repeat(30)}\n${'b'.repeat(30)}`);
    expect(truncationPoint(b, 50, 'utf-8')).toBe(31);
  });

  it('cuts mid-line when no break is near', () => {
    const b = enc('a'.repeat(10000));
    expect(truncationPoint(b, 5000, 'utf-8')).toBe(5000);
  });

  it('keeps UTF-16 code units whole', () => {
    const b = new Uint8Array(20).fill(0x41);
    expect(truncationPoint(b, 7, 'utf-16le') % 2).toBe(0);
    // "a\nb" in UTF-16LE, cut after the newline's two bytes.
    const nl = new Uint8Array([0x61, 0, 0x0a, 0, 0x62, 0, 0x63, 0]);
    expect(truncationPoint(nl, 6, 'utf-16le')).toBe(4);
    const nlBe = new Uint8Array([0, 0x61, 0, 0x0a, 0, 0x62, 0, 0x63]);
    expect(truncationPoint(nlBe, 6, 'utf-16be')).toBe(4);
  });

  it('returns the whole length when under the limit', () => {
    expect(truncationPoint(enc('abc'), 10, 'utf-8')).toBe(3);
  });
});

describe('textView', () => {
  const ok = (text: string, truncated = false) =>
    ({ status: 'ok', text, truncated, totalBytes: text.length }) as const;
  const textPlan = (
    mode: 'code' | 'plain' | 'markdown' | 'json',
    language?: string,
  ) =>
    ({ kind: 'text', mode, language, script: false }) as Extract<
      PreviewPlan,
      { kind: 'text' }
    >;
  const limits = {
    highlightMax: 20,
    markdownRenderMax: 30,
    jsonFormatMax: 40,
  };

  it('formats JSON that parses', () => {
    const v = textView(textPlan('json', 'json'), ok('{"a":1}'), limits);
    expect(v.formatted).toBe('{\n  "a": 1\n}');
    expect(v.language).toBe('json');
  });

  it('shows broken or truncated JSON as it is', () => {
    expect(
      textView(textPlan('json', 'json'), ok('{"a":'), limits).formatted,
    ).toBeNull();
    expect(
      textView(textPlan('json', 'json'), ok('{"a":1}', true), limits).formatted,
    ).toBeNull();
    const big = `[${'1,'.repeat(30)}1]`;
    expect(
      textView(textPlan('json', 'json'), ok(big), limits).formatted,
    ).toBeNull();
  });

  it('stops highlighting past the limit and says so', () => {
    const v = textView(textPlan('code', 'go'), ok('x'.repeat(21)), limits);
    expect(v).toMatchObject({ language: undefined, highlightSkipped: true });
    const small = textView(textPlan('code', 'go'), ok('x'), limits);
    expect(small).toMatchObject({ language: 'go', highlightSkipped: false });
  });

  it('does not report skipped highlighting for plain text', () => {
    const v = textView(textPlan('plain'), ok('x'.repeat(50)), limits);
    expect(v.highlightSkipped).toBe(false);
  });

  it('renders markdown only up to its limit', () => {
    expect(
      textView(textPlan('markdown', 'markdown'), ok('# hi'), limits).canRender,
    ).toBe(true);
    expect(
      textView(textPlan('markdown', 'markdown'), ok('x'.repeat(31)), limits)
        .canRender,
    ).toBe(false);
    expect(textView(textPlan('code', 'go'), ok('x'), limits).canRender).toBe(
      false,
    );
  });

  it('uses the production limits by default', () => {
    expect(PREVIEW_LIMITS).toMatchObject({
      textMax: 2 * 1024 * 1024,
      textTruncateTo: 256 * 1024,
      highlightMax: 256 * 1024,
    });
  });
});

describe('helpers', () => {
  it('formatJson', () => {
    expect(formatJson('[1,2]')).toBe('[\n  1,\n  2\n]');
    expect(formatJson('nope')).toBeNull();
  });

  it('formatBytes', () => {
    expect(formatBytes(500)).toBe('500 B');
    expect(formatBytes(256 * 1024)).toBe('256 KB');
    expect(formatBytes(14.2 * 1024 * 1024)).toBe('14.2 MB');
  });

  it('svgRasterSize scales up for sharpness and caps the long side', () => {
    expect(svgRasterSize(100, 50, 1)).toEqual({ width: 200, height: 100 });
    expect(svgRasterSize(100, 50, 3)).toEqual({ width: 300, height: 150 });
    expect(svgRasterSize(4000, 1000, 2)).toEqual({ width: 4096, height: 1024 });
    expect(svgRasterSize(0, 0, 1)).toEqual({ width: 1024, height: 1024 });
  });
});

describe('PDF', () => {
  const pdfCaps = { pdf: true };

  it('previews a PDF only where pdf.js runs', () => {
    expect(
      planPreview({ names: ['deck.pdf'], contentType: '' }, pdfCaps),
    ).toEqual({
      kind: 'pdf',
    });
    expect(
      planPreview({ names: ['deck'], contentType: 'application/pdf' }, pdfCaps),
    ).toEqual({ kind: 'pdf' });
    expect(planPreview({ names: ['deck.pdf'], contentType: '' })).toEqual({
      kind: 'none',
      reason: 'unsupported',
    });
  });

  it('still blocks a program dressed as a PDF', () => {
    expect(
      planPreview(
        { names: ['invoice.pdf.exe'], contentType: 'application/pdf' },
        pdfCaps,
      ).kind,
    ).toBe('none');
  });

  it('never previews a legacy unencrypted PDF', () => {
    expect(
      attachmentPreviewPlan(
        {
          filename: 'a.pdf',
          contentType: 'application/pdf',
          encryptedKey: new Uint8Array(0),
        },
        pdfCaps,
      ).kind,
    ).toBe('none');
    expect(
      attachmentPreviewPlan(
        {
          filename: 'a.pdf',
          contentType: 'application/pdf',
          encryptedKey: new Uint8Array(8),
        },
        pdfCaps,
      ).kind,
    ).toBe('pdf');
  });

  const UA = {
    chrome131:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    chrome119:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
    electron45:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) meza/0.4.6 Chrome/142.0.7444.59 Electron/45.5.0 Safari/537.36',
    androidWebView:
      'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.39 Mobile Safari/537.36',
    oldAndroidWebView:
      'Mozilla/5.0 (Linux; Android 7.0; SM-G930F Build/NRD90M; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0.6045.193 Mobile Safari/537.36',
    firefox140:
      'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
    firefox115:
      'Mozilla/5.0 (Windows NT 10.0; rv:115.0) Gecko/20100101 Firefox/115.0',
    safari18:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
    safari17:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15',
    iosSafari18:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1',
    iosWebView17:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    iosWebView14:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 14_8 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    iosChrome17:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
    iPadOs17:
      'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    wkWebViewDesktopMode:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
    node: 'Node.js/22',
  };

  it.each([
    ['chrome131', true],
    ['chrome119', false],
    ['electron45', true],
    ['androidWebView', true],
    ['oldAndroidWebView', false],
    ['firefox140', true],
    ['firefox115', false],
    ['safari18', true],
    ['safari17', false],
    ['iosSafari18', true],
    ['iosWebView17', false],
    ['iosWebView14', false],
    ['iosChrome17', false],
    ['iPadOs17', false],
    ['node', false],
  ] as const)('%s → %s', (name, expected) => {
    expect(
      pdfPreviewSupported({ userAgent: UA[name], contentVisibility: true }),
    ).toBe(expected);
  });

  it('judges a WebKit with no version by content-visibility', () => {
    const userAgent = UA.wkWebViewDesktopMode;
    expect(pdfPreviewSupported({ userAgent, contentVisibility: true })).toBe(
      true,
    );
    expect(pdfPreviewSupported({ userAgent, contentVisibility: false })).toBe(
      false,
    );
  });

  it('pdfPageSize fits the width and caps canvas pixels', () => {
    const a4 = { width: 595, height: 842 };
    const r = pdfPageSize(a4, 800, 2);
    expect(r.scale).toBeCloseTo(800 / 595);
    expect(r.cssHeight).toBeCloseTo(842 * (800 / 595));
    expect(r.outputScale).toBe(2);
    // Zoomed far in on a phone: the canvas stays under the cap.
    const big = pdfPageSize(a4, 3000, 3);
    const pixels =
      big.cssWidth * big.outputScale * big.cssHeight * big.outputScale;
    expect(pixels).toBeLessThanOrEqual(8_000_000 + 1);
    expect(big.outputScale).toBeLessThan(1);
  });
});
