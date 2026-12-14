/**
 * What the file viewer can show for an attachment, decided from its name and
 * declared type alone, before anything is fetched; and how the decrypted bytes
 * of a text file are turned into what is shown.
 *
 * Every input here is untrusted: the filename and content type come from the
 * sender's encrypted metadata, and a modified client can set either to
 * anything. So the type the viewer gives a blob is never the sender's string
 * unless it is on an allowlist (see `safeImageMime`), and text is always
 * rendered as text, never as markup.
 *
 * Pure functions only, so they can be tested in node.
 */
import { fileExtension, isDangerousFile } from './dangerousFiles.ts';

const KiB = 1024;
const MiB = 1024 * KiB;

export const PREVIEW_LIMITS = {
  /** Text up to this size is shown whole. */
  textMax: 2 * MiB,
  /** Larger text shows only its start, about this much of it. */
  textTruncateTo: 256 * KiB,
  /** Syntax highlighting stops here; past it the text is shown plain. */
  highlightMax: 256 * KiB,
  /** Markdown past this is shown as source, not rendered. */
  markdownRenderMax: 512 * KiB,
  /** JSON past this is shown as it is, not re-indented. */
  jsonFormatMax: 1 * MiB,
  /** How much of the start of a file is checked for binary content. */
  sniffBytes: 8 * KiB,
} as const;

export type TextMode = 'code' | 'plain' | 'markdown' | 'json';

/** `mime` is the type to give the decrypted blob: always a safe one. */
export type MediaPlan =
  | { kind: 'image'; mime: string }
  | { kind: 'svg'; mime: string }
  | { kind: 'video'; mime: string }
  | { kind: 'audio'; mime: string };

export type PreviewPlan =
  | MediaPlan
  | { kind: 'pdf' }
  | {
      kind: 'text';
      mode: TextMode;
      /** A highlight.js language from lowlight's `common` set */
      language?: string;
      /** A script a double-click could run: shown, with a banner, never run */
      script: boolean;
    }
  | { kind: 'none'; reason: 'blocked' | 'unsupported' };

// --- Exclusions ---------------------------------------------------------------

/**
 * Scripts on the dangerous-download list that are plain text. They're
 * previewed as inert text with a banner; their download still asks first.
 * Everything else on that list (programs, installers, disk images, archives,
 * macro documents, shortcuts) is never previewed.
 */
const SCRIPT_TEXT_EXTENSIONS: ReadonlyMap<string, string | undefined> = new Map(
  [
    ['sh', 'bash'],
    ['bash', 'bash'],
    ['zsh', 'bash'],
    ['csh', 'bash'],
    ['ksh', 'bash'],
    ['bat', undefined],
    ['cmd', undefined],
    ['ps1', undefined],
    ['ps1xml', 'xml'],
    ['ps2', undefined],
    ['psc1', 'xml'],
    ['psc2', 'xml'],
    ['js', 'javascript'],
    ['jse', undefined],
    ['vbs', 'vbnet'],
    ['vbe', undefined],
    ['vb', 'vbnet'],
    ['wsf', 'xml'],
    ['wsh', 'ini'],
    ['wsc', 'xml'],
    ['ws', undefined],
  ],
);

/**
 * Not on the dangerous-download list, but still never previewed: shortcuts
 * whose only purpose is to be opened.
 */
const PREVIEW_ONLY_BLOCKED: ReadonlySet<string> = new Set([
  'url',
  'desktop',
  'webloc',
  'website',
]);

function isBlocked(name: string): boolean {
  const ext = fileExtension(name);
  if (PREVIEW_ONLY_BLOCKED.has(ext)) return true;
  return isDangerousFile(name) && !SCRIPT_TEXT_EXTENSIONS.has(ext);
}

// --- Text types ---------------------------------------------------------------

/** Code by extension, to a language in lowlight's `common` set. */
const CODE_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  // TypeScript first: `.ts` is often labelled video/mp2t (MPEG transport
  // stream), and the extension has to win over that.
  ['ts', 'typescript'],
  ['tsx', 'typescript'],
  ['mts', 'typescript'],
  ['cts', 'typescript'],
  ['jsx', 'javascript'],
  ['mjs', 'javascript'],
  ['cjs', 'javascript'],
  ['go', 'go'],
  ['py', 'python'],
  ['pyi', 'python'],
  ['pyw', 'python'],
  ['rb', 'ruby'],
  ['rs', 'rust'],
  ['java', 'java'],
  ['kt', 'kotlin'],
  ['kts', 'kotlin'],
  ['c', 'c'],
  ['h', 'c'],
  ['cc', 'cpp'],
  ['cpp', 'cpp'],
  ['cxx', 'cpp'],
  ['hh', 'cpp'],
  ['hpp', 'cpp'],
  ['hxx', 'cpp'],
  ['cs', 'csharp'],
  ['m', 'objectivec'],
  ['mm', 'objectivec'],
  ['swift', 'swift'],
  ['php', 'php'],
  ['pl', 'perl'],
  ['pm', 'perl'],
  ['lua', 'lua'],
  ['r', 'r'],
  ['sql', 'sql'],
  ['graphql', 'graphql'],
  ['gql', 'graphql'],
  ['css', 'css'],
  ['scss', 'scss'],
  ['less', 'less'],
  ['html', 'xml'],
  ['htm', 'xml'],
  ['xhtml', 'xml'],
  ['xml', 'xml'],
  ['xsd', 'xml'],
  ['xsl', 'xml'],
  ['plist', 'xml'],
  ['csproj', 'xml'],
  ['vue', 'xml'],
  ['svelte', 'xml'],
  ['yaml', 'yaml'],
  ['yml', 'yaml'],
  ['toml', 'ini'],
  ['ini', 'ini'],
  ['cfg', 'ini'],
  ['conf', 'ini'],
  ['properties', 'ini'],
  ['env', 'ini'],
  ['editorconfig', 'ini'],
  ['diff', 'diff'],
  ['patch', 'diff'],
  ['mk', 'makefile'],
  ['ino', 'arduino'],
  ['wat', 'wasm'],
  ['fish', 'bash'],
]);

/** Text with no highlighting. */
const PLAIN_EXTENSIONS: ReadonlySet<string> = new Set([
  'txt',
  'text',
  'log',
  'csv',
  'tsv',
  'nfo',
  'rst',
  'adoc',
  'tex',
  'srt',
  'vtt',
  'sub',
  'gitignore',
  'gitattributes',
  'dockerignore',
  'dockerfile',
  'proto',
  'gradle',
  'scala',
  'dart',
  'ex',
  'exs',
  'erl',
  'hs',
  'clj',
  'zig',
  'nim',
  'tf',
  'hcl',
  'nix',
  'psm1',
  'psd1',
  'lock',
]);

const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set([
  'md',
  'markdown',
  'mdown',
  'mkd',
  'mdx',
]);

const JSON_EXTENSIONS: ReadonlySet<string> = new Set([
  'json',
  'jsonc',
  'json5',
  'geojson',
  'webmanifest',
  'har',
]);

/** Well-known names with no extension. Matched case-insensitively. */
const BARE_NAMES: ReadonlyMap<string, { mode: TextMode; language?: string }> =
  new Map([
    ['makefile', { mode: 'code', language: 'makefile' }],
    ['gnumakefile', { mode: 'code', language: 'makefile' }],
    ['dockerfile', { mode: 'plain' }],
    ['containerfile', { mode: 'plain' }],
    ['readme', { mode: 'plain' }],
    ['license', { mode: 'plain' }],
    ['licence', { mode: 'plain' }],
    ['copying', { mode: 'plain' }],
    ['changelog', { mode: 'plain' }],
    ['authors', { mode: 'plain' }],
    ['notice', { mode: 'plain' }],
    ['todo', { mode: 'plain' }],
    ['gemfile', { mode: 'code', language: 'ruby' }],
    ['rakefile', { mode: 'code', language: 'ruby' }],
    ['procfile', { mode: 'plain' }],
    ['.gitignore', { mode: 'plain' }],
    ['.env', { mode: 'code', language: 'ini' }],
    ['.editorconfig', { mode: 'code', language: 'ini' }],
    ['.bashrc', { mode: 'code', language: 'bash' }],
    ['.zshrc', { mode: 'code', language: 'bash' }],
    ['.profile', { mode: 'code', language: 'bash' }],
  ]);

// --- Media types --------------------------------------------------------------

/**
 * Raster image types that are safe to put on a blob: browsers render them as
 * a plain image even when the blob URL is opened in a tab of its own.
 */
const RASTER_IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/apng',
]);

const RASTER_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ['png', 'image/png'],
  ['apng', 'image/apng'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['jfif', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['avif', 'image/avif'],
  ['bmp', 'image/bmp'],
  ['ico', 'image/x-icon'],
]);

const VIDEO_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ['mp4', 'video/mp4'],
  ['m4v', 'video/mp4'],
  ['mov', 'video/quicktime'],
  ['webm', 'video/webm'],
  ['ogv', 'video/ogg'],
  ['mkv', 'video/x-matroska'],
]);

const AUDIO_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ['mp3', 'audio/mpeg'],
  ['m4a', 'audio/mp4'],
  ['aac', 'audio/aac'],
  ['wav', 'audio/wav'],
  ['ogg', 'audio/ogg'],
  ['oga', 'audio/ogg'],
  ['opus', 'audio/ogg'],
  ['flac', 'audio/flac'],
  ['weba', 'audio/webm'],
]);

/** A declared media type, lowercased and without parameters. */
function baseType(contentType: string): string {
  return contentType.split(';')[0].trim().toLowerCase();
}

/**
 * The type to give a decrypted image blob. The sender's type only when it is
 * a raster type; anything else (above all `image/svg+xml`, which can carry
 * script) becomes `fallback`. Browsers sniff raster formats, so a real image
 * still renders, and an opened blob URL can't run anything.
 */
export function safeImageMime(
  contentType: string,
  fallback = 'application/octet-stream',
): string {
  const t = baseType(contentType);
  return RASTER_IMAGE_TYPES.has(t) ? t : fallback;
}

/** A `video/` or `audio/` type, as declared, if it has that shape. */
function mediaType(contentType: string, prefix: 'video/' | 'audio/') {
  const t = baseType(contentType);
  return /^(video|audio)\/[a-z0-9.+-]+$/.test(t) && t.startsWith(prefix)
    ? t
    : null;
}

// --- Capabilities ---------------------------------------------------------------

/** What this device can preview beyond what every supported browser can. */
export interface PreviewCaps {
  /** pdf.js runs here (see pdfPreviewSupported) */
  pdf: boolean;
}

/**
 * Whether pdf.js 6 can run here. Its legacy build supports Chromium 125+
 * (Chrome, Edge, Electron, Android WebView), Firefox ESR (128+) and Safari
 * 18+; below that a PDF downloads instead of opening. On iOS every browser is
 * WebKit, so the iOS version decides. A WebKit that gives no version (an
 * iPad's WKWebView sends a Mac user agent without one) is judged by
 * `contentVisibility`: CSS `content-visibility` arrived in Safari 18.
 * Anything unrecognised downloads.
 */
export function pdfPreviewSupported(env: {
  userAgent: string;
  contentVisibility: boolean;
}): boolean {
  const ua = env.userAgent;
  const ios = /\b(?:iPhone|iPad|iPod)\b.*? OS (\d+)_/.exec(ua);
  if (ios) return Number(ios[1]) >= 18;
  const chromium = /\b(?:Chrome|Chromium)\/(\d+)/.exec(ua);
  if (chromium) return Number(chromium[1]) >= 125;
  const firefox = /\bFirefox\/(\d+)/.exec(ua);
  if (firefox) return Number(firefox[1]) >= 128;
  const safari = /\bVersion\/(\d+)[.\d]* (?:Mobile\/\S+ )?Safari\//.exec(ua);
  if (safari) return Number(safari[1]) >= 18;
  if (/\bAppleWebKit\//.test(ua)) return env.contentVisibility;
  return false;
}

let runtimeCaps: PreviewCaps | undefined;

/** This device's capabilities, worked out once. */
export function runtimePreviewCaps(): PreviewCaps {
  if (!runtimeCaps) {
    const userAgent =
      typeof navigator === 'undefined' ? '' : (navigator.userAgent ?? '');
    const contentVisibility =
      typeof CSS !== 'undefined' &&
      typeof CSS.supports === 'function' &&
      CSS.supports('content-visibility', 'auto');
    runtimeCaps = {
      pdf: pdfPreviewSupported({ userAgent, contentVisibility }),
    };
  }
  return runtimeCaps;
}

const NO_CAPS: PreviewCaps = { pdf: false };

// --- Planning -----------------------------------------------------------------

/** The extension used to pick a type: the first name that has one. */
function typingExtension(names: readonly string[]): string {
  for (const n of names) {
    const ext = fileExtension(n);
    if (ext) return ext;
  }
  return '';
}

function bareName(names: readonly string[]) {
  for (const n of names) {
    const hit = BARE_NAMES.get(n.trim().toLowerCase());
    if (hit) return hit;
  }
  return undefined;
}

function textPlan(
  mode: TextMode,
  language: string | undefined,
  script: boolean,
): PreviewPlan {
  return { kind: 'text', mode, language, script };
}

/**
 * Plan a preview from what is known before fetching: the names (the one
 * shown first; a Space entry adds its original filename) and the declared
 * content type. `caps` says what this device can do beyond the basics.
 */
export function planPreview(
  file: {
    names: readonly string[];
    contentType: string;
  },
  caps: PreviewCaps = NO_CAPS,
): PreviewPlan {
  const names = file.names.filter((n) => n.trim() !== '');
  if (names.some(isBlocked)) return { kind: 'none', reason: 'blocked' };

  const ct = baseType(file.contentType);
  const ext = typingExtension(names);

  // Scripts: any name being one is enough for the banner.
  const scriptExt = names
    .map(fileExtension)
    .find((e) => SCRIPT_TEXT_EXTENSIONS.has(e));
  if (scriptExt !== undefined) {
    return textPlan(
      SCRIPT_TEXT_EXTENSIONS.get(scriptExt) ? 'code' : 'plain',
      SCRIPT_TEXT_EXTENSIONS.get(scriptExt),
      true,
    );
  }

  // Text by extension wins over the declared type (`.ts` as video/mp2t).
  if (MARKDOWN_EXTENSIONS.has(ext))
    return textPlan('markdown', 'markdown', false);
  if (JSON_EXTENSIONS.has(ext)) return textPlan('json', 'json', false);
  const lang = CODE_EXTENSIONS.get(ext);
  if (lang) return textPlan('code', lang, false);
  if (PLAIN_EXTENSIONS.has(ext)) return textPlan('plain', undefined, false);

  // Documents.
  if (ext === 'pdf' || ct === 'application/pdf') {
    return caps.pdf ? { kind: 'pdf' } : { kind: 'none', reason: 'unsupported' };
  }

  // Media.
  if (ext === 'svg' || ct === 'image/svg+xml')
    return { kind: 'svg', mime: 'image/svg+xml' };
  if (ct.startsWith('image/') || RASTER_EXTENSIONS.has(ext)) {
    return {
      kind: 'image',
      mime: safeImageMime(ct, RASTER_EXTENSIONS.get(ext) ?? 'image/webp'),
    };
  }
  const video = mediaType(ct, 'video/') ?? VIDEO_EXTENSIONS.get(ext);
  if (video && !AUDIO_EXTENSIONS.has(ext))
    return { kind: 'video', mime: video };
  const audio = mediaType(ct, 'audio/') ?? AUDIO_EXTENSIONS.get(ext);
  if (audio) return { kind: 'audio', mime: audio };
  if (video) return { kind: 'video', mime: video };

  // Text by name or declared type.
  const bare = ext ? undefined : bareName(names);
  if (bare) return textPlan(bare.mode, bare.language, false);
  if (ct === 'text/markdown' || ct === 'text/x-markdown')
    return textPlan('markdown', 'markdown', false);
  if (ct === 'application/json' || ct.endsWith('+json'))
    return textPlan('json', 'json', false);
  if (
    ct === 'application/xml' ||
    ct === 'text/xml' ||
    ct === 'text/html' ||
    ct.endsWith('+xml')
  )
    return textPlan('code', 'xml', false);
  if (ct.startsWith('text/')) return textPlan('plain', undefined, false);

  return { kind: 'none', reason: 'unsupported' };
}

/**
 * Plan for an attachment. `altFilename` is a second name to consider (a Space
 * entry's original filename, when it was renamed). Legacy unencrypted
 * attachments are served by URL, not decrypted here, so of them only images
 * are previewed, as before.
 */
export function attachmentPreviewPlan(
  att: {
    filename: string;
    contentType: string;
    encryptedKey: Uint8Array;
    altFilename?: string;
  },
  caps: PreviewCaps = runtimePreviewCaps(),
): PreviewPlan {
  const plan = planPreview(
    {
      names: [att.filename, att.altFilename ?? ''],
      contentType: att.contentType,
    },
    caps,
  );
  if (att.encryptedKey.length > 0) return plan;
  if (plan.kind === 'image') return plan;
  if (plan.kind === 'svg') return { kind: 'image', mime: plan.mime };
  return { kind: 'none', reason: 'unsupported' };
}

export function isPreviewable(
  att: Parameters<typeof attachmentPreviewPlan>[0],
  caps?: PreviewCaps,
): boolean {
  return attachmentPreviewPlan(att, caps).kind !== 'none';
}

/**
 * Split a message's attachments the way it shows them: images (a thumbnail
 * tile, in a grid when several) and the rest (videos and file cards). An
 * "image/png" named setup.exe is not an image here, it gets a download card.
 * The skeleton shown before decryption uses the same split, so it reserves
 * the same boxes. `gallery` is the viewer's order: images, then the rest.
 */
export function splitAttachmentsForDisplay<
  T extends Parameters<typeof attachmentPreviewPlan>[0],
>(
  attachments: readonly T[],
  caps?: PreviewCaps,
): { images: T[]; others: T[]; gallery: T[] } {
  const images: T[] = [];
  const others: T[] = [];
  for (const a of attachments) {
    const kind = attachmentPreviewPlan(a, caps).kind;
    if (
      a.contentType.startsWith('image/') &&
      (kind === 'image' || kind === 'svg')
    )
      images.push(a);
    else others.push(a);
  }
  return {
    images,
    others,
    gallery: [...images, ...others].filter((a) => isPreviewable(a, caps)),
  };
}

// --- Decoding text ------------------------------------------------------------

/** Magic numbers of executables, refused whatever the name says. */
function looksExecutable(b: Uint8Array): boolean {
  if (b.length >= 2 && b[0] === 0x4d && b[1] === 0x5a) return true; // MZ (PE)
  if (b.length < 4) return false;
  const m = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  return (
    m === 0x7f454c46 || // ELF
    m === 0xfeedface ||
    m === 0xfeedfacf ||
    m === 0xcefaedfe ||
    m === 0xcffaedfe || // Mach-O
    m === 0xcafebabe // Mach-O universal (and Java class files)
  );
}

type Encoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1252';

function detectBom(b: Uint8Array): { encoding: Encoding; skip: number } | null {
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf)
    return { encoding: 'utf-8', skip: 3 };
  if (b[0] === 0xff && b[1] === 0xfe) return { encoding: 'utf-16le', skip: 2 };
  if (b[0] === 0xfe && b[1] === 0xff) return { encoding: 'utf-16be', skip: 2 };
  return null;
}

/** Share of bytes in `sample` that are control characters text never has. */
function controlRatio(sample: Uint8Array): number {
  if (sample.length === 0) return 0;
  let n = 0;
  for (const c of sample) {
    // Tab, LF, VT, FF, CR and ESC (ANSI colours in logs) are fine.
    if ((c < 0x20 && ![9, 10, 11, 12, 13, 27].includes(c)) || c === 0x7f) n++;
  }
  return n / sample.length;
}

/**
 * Where to cut `bytes` (in `encoding`) so the result is at most `limit`
 * bytes, ends on a whole character and, if a line ends in the last 4 KiB
 * before the limit, at the end of that line.
 */
export function truncationPoint(
  bytes: Uint8Array,
  limit: number,
  encoding: Encoding,
): number {
  if (bytes.length <= limit) return bytes.length;
  let end = limit;
  if (encoding === 'utf-8') {
    // Back off continuation bytes (10xxxxxx) to the start of a character.
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  } else if (encoding !== 'windows-1252') {
    end -= end % 2;
  }
  const floor = Math.max(0, end - 4 * KiB);
  for (let i = end - 1; i >= floor; i--) {
    if (bytes[i] === 0x0a) {
      // A UTF-16 newline is two bytes; keep both.
      const after = encoding === 'utf-16le' ? i + 2 : i + 1;
      if (encoding.startsWith('utf-16') && after % 2 !== 0) continue;
      return Math.min(after, end);
    }
  }
  return end;
}

export type DecodedText =
  | {
      status: 'ok';
      text: string;
      /** Only the start is shown */
      truncated: boolean;
      /** Size of the whole file in bytes */
      totalBytes: number;
    }
  | { status: 'binary' | 'executable' };

/**
 * Decode a decrypted file for the text viewer. Refuses executables and binary
 * content, and keeps only the start of files over `PREVIEW_LIMITS.textMax`.
 */
export function decodePreviewText(
  bytes: Uint8Array,
  limits: Pick<
    typeof PREVIEW_LIMITS,
    'textMax' | 'textTruncateTo' | 'sniffBytes'
  > = PREVIEW_LIMITS,
): DecodedText {
  if (looksExecutable(bytes)) return { status: 'executable' };

  const bom = detectBom(bytes);
  const body = bom ? bytes.subarray(bom.skip) : bytes;
  const sample = body.subarray(0, limits.sniffBytes);

  let encoding: Encoding;
  if (bom) {
    encoding = bom.encoding;
  } else {
    if (sample.includes(0)) return { status: 'binary' };
    encoding = 'utf-8';
    if (!isUtf8(body.subarray(0, Math.min(body.length, limits.textMax)))) {
      // Not UTF-8: an older single-byte log, or binary without NULs.
      if (controlRatio(sample) > 0.01) return { status: 'binary' };
      encoding = 'windows-1252';
    }
  }

  const truncated = body.length > limits.textMax;
  const end = truncated
    ? truncationPoint(body, limits.textTruncateTo, encoding)
    : body.length;
  let text: string;
  try {
    text = new TextDecoder(encoding, { fatal: encoding === 'utf-8' }).decode(
      body.subarray(0, end),
    );
  } catch {
    return { status: 'binary' };
  }
  return { status: 'ok', text, truncated, totalBytes: bytes.length };
}

function isUtf8(bytes: Uint8Array): boolean {
  // A cut at the limit can split a character; check up to its start.
  let end = bytes.length;
  let back = 0;
  while (end > 0 && back < 3 && (bytes[end - 1] & 0xc0) === 0x80) {
    end--;
    back++;
  }
  if (end > 0 && bytes[end - 1] >= 0xc0) end--;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end));
    return true;
  } catch {
    return false;
  }
}

// --- Showing text -------------------------------------------------------------

export interface TextView {
  /** Text to show in source view */
  source: string;
  /** JSON re-indented, when it parsed and wasn't too big */
  formatted: string | null;
  /** Markdown may be rendered */
  canRender: boolean;
  /** Highlight with this language, or show plain */
  language: string | undefined;
  /** It had a language but was too big to highlight */
  highlightSkipped: boolean;
}

/** Re-indent JSON; null when it doesn't parse. */
export function formatJson(text: string): string | null {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return null;
  }
}

/**
 * Decide, for decoded text, what the viewer offers. Sizes are measured in
 * UTF-16 code units, close enough to bytes for limits like these.
 */
export function textView(
  plan: Extract<PreviewPlan, { kind: 'text' }>,
  decoded: Extract<DecodedText, { status: 'ok' }>,
  limits: Pick<
    typeof PREVIEW_LIMITS,
    'highlightMax' | 'markdownRenderMax' | 'jsonFormatMax'
  > = PREVIEW_LIMITS,
): TextView {
  const { text, truncated } = decoded;
  const formatted =
    plan.mode === 'json' && !truncated && text.length <= limits.jsonFormatMax
      ? formatJson(text)
      : null;
  const shown = formatted ?? text;
  const tooBig = shown.length > limits.highlightMax;
  return {
    source: text,
    formatted,
    canRender:
      plan.mode === 'markdown' && text.length <= limits.markdownRenderMax,
    language: tooBig ? undefined : plan.language,
    highlightSkipped: tooBig && plan.language !== undefined,
  };
}

/** "1.4 MB", for the notices. */
export function formatBytes(n: number): string {
  if (n < KiB) return `${n} B`;
  if (n < MiB) return `${Math.round(n / KiB)} KB`;
  return `${(n / MiB).toFixed(1)} MB`;
}

/**
 * Pixel size to rasterize an SVG at: its intrinsic size scaled for sharpness
 * on this screen, the longer side capped so the canvas stays within what
 * mobile browsers allow.
 */
export function svgRasterSize(
  width: number,
  height: number,
  devicePixelRatio: number,
  maxSide = 4096,
): { width: number; height: number } {
  const w = width > 0 ? width : 512;
  const h = height > 0 ? height : 512;
  const scale = Math.min(
    maxSide / Math.max(w, h),
    Math.max(2, devicePixelRatio),
  );
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

/**
 * Size of a rendered PDF page: `cssWidth` wide on screen, drawn at the
 * screen's pixel ratio unless that would make the canvas larger than
 * `maxPixels` (mobile browsers cap canvas memory, iOS around 16.7 million
 * pixels per canvas).
 */
export function pdfPageSize(
  page: { width: number; height: number },
  cssWidth: number,
  devicePixelRatio: number,
  maxPixels = 8_000_000,
): {
  /** Scale from PDF points to CSS pixels */
  scale: number;
  cssWidth: number;
  cssHeight: number;
  /** Canvas pixels per CSS pixel */
  outputScale: number;
} {
  const scale = cssWidth / page.width;
  const cssHeight = page.height * scale;
  const fit = Math.sqrt(maxPixels / Math.max(1, cssWidth * cssHeight));
  const outputScale = Math.max(0.25, Math.min(devicePixelRatio || 1, fit));
  return { scale, cssWidth, cssHeight, outputScale };
}
