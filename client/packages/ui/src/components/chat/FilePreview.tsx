/**
 * Viewer bodies for everything but raster images: text and code, Markdown,
 * JSON, video, audio, SVG and PDF. Loaded on demand by ImageViewer.
 *
 * Files are decrypted on this device and rendered locally. Nothing here hands
 * content to anything that can run it: text is React text (highlighting comes
 * from a syntax tree, never injected HTML), Markdown goes through the
 * sanitizing renderer, SVG is drawn to a bitmap first, and PDF pages are
 * drawn to canvases with scripting, links and forms left out.
 */
import { acquireBlobURL, isSessionReady, onSessionReady } from '@meza/core';
import {
  DownloadSimpleIcon,
  FileIcon,
  MusicNotesIcon,
  WarningIcon,
} from '@phosphor-icons/react';
import { common, createLowlight } from 'lowlight';
import {
  type ComponentType,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import type { ViewerAttachment } from '../../stores/imageViewer.ts';
import { decryptAttachmentBytes } from '../../utils/attachmentFile.ts';
import {
  type DecodedText,
  decodePreviewText,
  formatBytes,
  PREVIEW_LIMITS,
  type PreviewPlan,
  svgRasterSize,
  textView,
} from '../../utils/filePreview.ts';
import { MarkdownRenderer } from '../shared/MarkdownRenderer.tsx';
import type { PdfDocumentProps, PdfFailure } from './PdfDocument.tsx';
import { ViewerCacheCtx } from './viewerCache.ts';

type TextPlan = Extract<PreviewPlan, { kind: 'text' }>;
type MediaPlan = Extract<PreviewPlan, { kind: 'svg' | 'video' | 'audio' }>;

const lowlight = createLowlight(common);

// pdf.js is large: its own chunk, fetched the first time a PDF is opened. If
// that fetch fails (offline, say), the viewer says so instead of breaking.
const PdfDocument = lazy(
  (): Promise<{ default: ComponentType<PdfDocumentProps> }> =>
    import('./PdfDocument.tsx').catch(() => ({ default: PdfUnavailable })),
);

function PdfUnavailable({ onFail }: { onFail: (why: PdfFailure) => void }) {
  useEffect(() => onFail('unavailable'), [onFail]);
  return null;
}

// --- Decrypting -----------------------------------------------------------------

function useSessionReady(): boolean {
  const [ok, setOk] = useState(isSessionReady);
  useEffect(() => {
    if (ok) return;
    return onSessionReady(() => setOk(true));
  }, [ok]);
  return ok;
}

type Loaded<T> =
  | { state: 'loading' }
  | { state: 'ready'; value: T }
  | { state: 'error' };

/**
 * Decrypt the attachment once per viewer session and keep what `prepare` and
 * `commit` make of its bytes in `store` (one of the viewer cache maps).
 * `commit` runs only for a result that is still wanted and not already
 * cached, so it can take a reference (a blob URL) the cache will release.
 */
function useDecrypted<R, T>(
  attachment: ViewerAttachment,
  channelId: string,
  store: Map<string, T>,
  key: string,
  prepare: (bytes: Uint8Array) => Promise<R> | R,
  commit: (prepared: R) => T,
): Loaded<T> {
  const sessionOk = useSessionReady();
  const [loaded, setLoaded] = useState<Loaded<T>>(() => {
    const cached = store.get(key);
    return cached === undefined
      ? { state: 'loading' }
      : { state: 'ready', value: cached };
  });

  useEffect(() => {
    const cached = store.get(key);
    if (cached !== undefined) {
      setLoaded({ state: 'ready', value: cached });
      return;
    }
    setLoaded({ state: 'loading' });
    if (!sessionOk) return;
    let cancelled = false;
    (async () => {
      try {
        const bytes = await decryptAttachmentBytes(channelId, attachment);
        if (cancelled) return;
        const prepared = await prepare(bytes);
        if (cancelled) return;
        let value = store.get(key);
        if (value === undefined) {
          value = commit(prepared);
          store.set(key, value);
        }
        setLoaded({ state: 'ready', value });
      } catch (err) {
        console.error(`[E2EE] Preview failed for ${attachment.id}:`, err);
        if (!cancelled) setLoaded({ state: 'error' });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attachment, channelId, store, key, prepare, commit, sessionOk]);

  return loaded;
}

/** A blob URL for the decrypted file, held by the viewer cache. */
function useDecryptedUrl(
  attachment: ViewerAttachment,
  channelId: string,
  key: string,
  toBlob: (bytes: Uint8Array) => Promise<Blob> | Blob,
): Loaded<string> {
  const cache = useContext(ViewerCacheCtx);
  const commit = useMemo(
    () => (blob: Blob) => acquireBlobURL(key, blob),
    [key],
  );
  return useDecrypted(attachment, channelId, cache.urls, key, toBlob, commit);
}

// --- Shared pieces --------------------------------------------------------------

/**
 * Stops clicks inside the body from closing the viewer. Keys are left to
 * bubble, so the gallery's arrow keys work with focus in a toolbar.
 */
function Body({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: stopPropagation wrapper, not interactive
    <div
      className={className}
      onClick={(e) => e.stopPropagation()}
      role="presentation"
    >
      {children}
    </div>
  );
}

function Status({ children }: { children: ReactNode }) {
  return (
    <Body className="text-sm text-white/70">
      <span className="animate-pulse">{children}</span>
    </Body>
  );
}

/** Shown when a file can't be previewed: why, and a way to download it. */
export function NoPreview({
  attachment,
  message,
  onDownload,
}: {
  attachment: ViewerAttachment;
  message: string;
  onDownload: () => void;
}) {
  return (
    <Body className="flex w-[min(24rem,calc(100vw-2rem))] flex-col items-center gap-3 rounded-xl border border-border bg-bg-elevated px-6 py-8 text-center">
      <FileIcon size={40} className="text-text-muted" aria-hidden="true" />
      <div className="min-w-0 max-w-full">
        <p className="truncate text-sm font-medium text-text">
          {attachment.filename}
        </p>
        <p className="text-xs text-text-muted">
          {formatBytes(Number(attachment.sizeBytes))}
        </p>
      </div>
      <p className="text-sm text-text-muted">{message}</p>
      <button
        type="button"
        onClick={onDownload}
        className="flex items-center gap-2 rounded-md bg-accent px-4 py-2 text-sm font-medium text-black hover:bg-accent-hover"
      >
        <DownloadSimpleIcon size={16} aria-hidden="true" />
        Download
      </button>
    </Body>
  );
}

// --- Text -----------------------------------------------------------------------

const LANGUAGE_LABELS: Record<string, string> = {
  arduino: 'Arduino',
  bash: 'Shell',
  c: 'C',
  cpp: 'C++',
  csharp: 'C#',
  css: 'CSS',
  diff: 'Diff',
  go: 'Go',
  graphql: 'GraphQL',
  ini: 'Config',
  java: 'Java',
  javascript: 'JavaScript',
  json: 'JSON',
  kotlin: 'Kotlin',
  less: 'Less',
  lua: 'Lua',
  makefile: 'Makefile',
  markdown: 'Markdown',
  objectivec: 'Objective-C',
  perl: 'Perl',
  php: 'PHP',
  python: 'Python',
  r: 'R',
  ruby: 'Ruby',
  rust: 'Rust',
  scss: 'SCSS',
  sql: 'SQL',
  swift: 'Swift',
  typescript: 'TypeScript',
  vbnet: 'Visual Basic',
  wasm: 'WebAssembly',
  xml: 'XML / HTML',
  yaml: 'YAML',
};

type HastNodes = ReturnType<typeof lowlight.highlight>['children'];

/** Render highlight tokens as spans. Text stays text; no HTML is parsed. */
function renderTokens(nodes: HastNodes): ReactNode[] {
  return nodes.map((node, i) => {
    if (node.type === 'text') return node.value;
    if (node.type !== 'element') return null;
    const cls = node.properties.className;
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: tokens are static for a given text
      <span key={i} className={Array.isArray(cls) ? cls.join(' ') : undefined}>
        {renderTokens(node.children as HastNodes)}
      </span>
    );
  });
}

function CodeText({
  text,
  language,
  wrap,
}: {
  text: string;
  language: string | undefined;
  wrap: boolean;
}) {
  const tokens = useMemo(() => {
    if (!language || !lowlight.registered(language)) return null;
    try {
      return renderTokens(lowlight.highlight(language, text).children);
    } catch {
      return null;
    }
  }, [text, language]);
  return (
    <pre
      className={`hljs m-0 min-h-full p-4 font-mono text-[0.8125rem] leading-relaxed text-text ${
        wrap ? 'whitespace-pre-wrap break-words' : 'w-max min-w-full'
      }`}
    >
      <code>{tokens ?? text}</code>
    </pre>
  );
}

function Banner({
  tone,
  children,
}: {
  tone: 'warning' | 'info';
  children: ReactNode;
}) {
  return (
    <div
      role={tone === 'warning' ? 'note' : undefined}
      className={`flex items-start gap-2 border-b border-border px-4 py-2 text-xs ${
        tone === 'warning'
          ? 'bg-warning/10 text-warning'
          : 'bg-bg-surface text-text-muted'
      }`}
    >
      {tone === 'warning' && (
        <WarningIcon
          size={14}
          className="mt-px flex-shrink-0"
          aria-hidden="true"
        />
      )}
      <span>{children}</span>
    </div>
  );
}

function Toggle({
  options,
  value,
  onChange,
  label,
}: {
  options: [string, string][];
  value: string;
  onChange: (v: string) => void;
  label: string;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a pair of toggle buttons, not a form fieldset
    <div
      role="group"
      aria-label={label}
      className="flex rounded-md border border-border p-0.5"
    >
      {options.map(([v, text]) => (
        <button
          key={v}
          type="button"
          aria-pressed={value === v}
          onClick={() => onChange(v)}
          className={`rounded px-2 py-0.5 text-xs ${
            value === v
              ? 'bg-bg-surface text-text'
              : 'text-text-muted hover:text-text'
          }`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

const decodeText = (bytes: Uint8Array): DecodedText => decodePreviewText(bytes);
const keepText = (decoded: DecodedText) => decoded;

function TextPreview({
  attachment,
  channelId,
  plan,
  onDownload,
}: {
  attachment: ViewerAttachment;
  channelId: string;
  plan: TextPlan;
  onDownload: () => void;
}) {
  const cache = useContext(ViewerCacheCtx);
  const loaded = useDecrypted(
    attachment,
    channelId,
    cache.texts,
    `viewer-text-${attachment.id}`,
    decodeText,
    keepText,
  );

  if (loaded.state === 'loading') return <Status>Decrypting…</Status>;
  if (loaded.state === 'error')
    return (
      <NoPreview
        attachment={attachment}
        message="Couldn't decrypt this file."
        onDownload={onDownload}
      />
    );
  const decoded = loaded.value;
  if (decoded.status !== 'ok')
    return (
      <NoPreview
        attachment={attachment}
        message={
          decoded.status === 'executable'
            ? "This file is a program, so it isn't previewed."
            : "This file isn't text, so it can't be previewed."
        }
        onDownload={onDownload}
      />
    );
  return <TextPanel plan={plan} decoded={decoded} />;
}

function TextPanel({
  plan,
  decoded,
}: {
  plan: TextPlan;
  decoded: Extract<DecodedText, { status: 'ok' }>;
}) {
  const view = useMemo(() => textView(plan, decoded), [plan, decoded]);
  const [rendered, setRendered] = useState(true);
  const [formatted, setFormatted] = useState(true);
  const [wrap, setWrap] = useState(plan.mode !== 'code');

  const showRendered = view.canRender && rendered;
  const showFormatted = view.formatted !== null && formatted;
  const text = showFormatted ? (view.formatted ?? '') : view.source;
  const label =
    (plan.language && LANGUAGE_LABELS[plan.language]) ??
    (plan.mode === 'plain' ? 'Text' : 'Code');

  return (
    <Body className="flex h-[calc(100dvh-13rem)] w-[min(64rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-lg border border-border bg-bg-base text-left">
      <div className="flex flex-wrap items-center gap-2 border-b border-border bg-bg-elevated px-3 py-2">
        <span className="mr-auto text-xs font-medium text-text-muted">
          {label}
        </span>
        {view.canRender && (
          <Toggle
            label="Markdown view"
            value={rendered ? 'rendered' : 'source'}
            onChange={(v) => setRendered(v === 'rendered')}
            options={[
              ['rendered', 'Rendered'],
              ['source', 'Source'],
            ]}
          />
        )}
        {view.formatted !== null && (
          <Toggle
            label="JSON view"
            value={formatted ? 'formatted' : 'raw'}
            onChange={(v) => setFormatted(v === 'formatted')}
            options={[
              ['formatted', 'Formatted'],
              ['raw', 'Raw'],
            ]}
          />
        )}
        {!showRendered && (
          <button
            type="button"
            aria-pressed={wrap}
            onClick={() => setWrap((w) => !w)}
            className={`rounded-md border border-border px-2 py-1 text-xs ${
              wrap
                ? 'bg-bg-surface text-text'
                : 'text-text-muted hover:text-text'
            }`}
          >
            Wrap lines
          </button>
        )}
      </div>
      {plan.script && (
        <Banner tone="warning">
          This is a script. It's shown here as text, so you can read it, and
          nothing in it runs. Downloading it asks you to confirm first.
        </Banner>
      )}
      {decoded.truncated && (
        <Banner tone="info">
          Showing the first {formatBytes(PREVIEW_LIMITS.textTruncateTo)} of{' '}
          {formatBytes(decoded.totalBytes)}. Download the file to see all of it.
        </Banner>
      )}
      {plan.mode === 'markdown' && !view.canRender && (
        <Banner tone="info">
          Too large to render, so it's shown as source.
        </Banner>
      )}
      {view.highlightSkipped && !showRendered && (
        <Banner tone="info">
          Too large to highlight, so it's shown as plain text.
        </Banner>
      )}
      <section
        className="min-h-0 flex-1 overflow-auto overscroll-contain"
        data-viewer-pan-x=""
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard scrollable
        tabIndex={0}
        aria-label="File contents"
      >
        {showRendered ? (
          <MarkdownRenderer
            content={view.source}
            variant="document"
            className="mx-auto max-w-3xl px-6 py-4"
          />
        ) : (
          <CodeText text={text} language={view.language} wrap={wrap} />
        )}
      </section>
    </Body>
  );
}

// --- Media ----------------------------------------------------------------------

/** Draw an SVG to a PNG. Loaded as an image, it can't run script or fetch. */
async function rasterizeSvg(bytes: Uint8Array): Promise<Blob> {
  const svgUrl = URL.createObjectURL(
    new Blob([bytes as BlobPart], { type: 'image/svg+xml' }),
  );
  try {
    const img = new Image();
    img.src = svgUrl;
    await img.decode();
    const size = svgRasterSize(
      img.naturalWidth,
      img.naturalHeight,
      window.devicePixelRatio || 1,
    );
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('No 2D canvas context');
    ctx.drawImage(img, 0, 0, size.width, size.height);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('toBlob failed'))),
        'image/png',
      ),
    );
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

const MEDIA_LIMITS_CLASS =
  'max-h-[calc(100dvh-13rem)] max-w-[calc(100vw-2rem)] rounded-md';

/** Light and dark squares, so transparent SVGs show on the dark backdrop. */
const CHECKERBOARD = {
  backgroundColor: '#f4f4f5',
  backgroundImage:
    'conic-gradient(#d4d4d8 25%, transparent 0 50%, #d4d4d8 0 75%, transparent 0)',
  backgroundSize: '16px 16px',
};

function MediaPreview({
  attachment,
  channelId,
  plan,
  onDownload,
}: {
  attachment: ViewerAttachment;
  channelId: string;
  plan: MediaPlan;
  onDownload: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const toBlob = useMemo(
    () =>
      plan.kind === 'svg'
        ? rasterizeSvg
        : (bytes: Uint8Array) =>
            new Blob([bytes as BlobPart], { type: plan.mime }),
    [plan],
  );
  const loaded = useDecryptedUrl(
    attachment,
    channelId,
    `viewer-${plan.kind}-${attachment.id}`,
    toBlob,
  );

  // A new item starts with a clean slate.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset per attachment
  useEffect(() => setFailed(false), [attachment.id]);

  if (loaded.state === 'loading') return <Status>Decrypting…</Status>;
  if (loaded.state === 'error' || failed) {
    const message =
      loaded.state === 'error'
        ? plan.kind === 'svg'
          ? "This SVG couldn't be shown."
          : "Couldn't decrypt this file."
        : `This ${plan.kind} format can't be played here.`;
    return (
      <NoPreview
        attachment={attachment}
        message={message}
        onDownload={onDownload}
      />
    );
  }

  const src = loaded.value;
  if (plan.kind === 'svg') {
    return (
      <Body className="touch-none">
        <img
          src={src}
          alt={attachment.filename}
          draggable={false}
          className={`${MEDIA_LIMITS_CLASS} select-none object-contain`}
          style={CHECKERBOARD}
        />
      </Body>
    );
  }
  if (plan.kind === 'video') {
    return (
      <Body>
        <video
          key={src}
          src={src}
          controls
          playsInline
          preload="metadata"
          className={`${MEDIA_LIMITS_CLASS} bg-black`}
          onError={() => setFailed(true)}
        >
          <track kind="captions" />
        </video>
      </Body>
    );
  }
  return (
    <Body className="flex w-[min(28rem,calc(100vw-2rem))] flex-col items-center gap-4 rounded-xl border border-border bg-bg-elevated px-6 py-8">
      <MusicNotesIcon
        size={40}
        className="text-text-muted"
        aria-hidden="true"
      />
      <p className="max-w-full truncate text-sm font-medium text-text">
        {attachment.filename}
      </p>
      {/* biome-ignore lint/a11y/useMediaCaption: user-shared audio has no captions to offer */}
      <audio
        key={src}
        src={src}
        controls
        preload="metadata"
        className="w-full"
        onError={() => setFailed(true)}
      />
    </Body>
  );
}

// --- PDF ----------------------------------------------------------------------

const keepBytes = (bytes: Uint8Array) => bytes;

const PDF_FAILURES: Record<PdfFailure, string> = {
  password:
    "This PDF is password-protected, so it can't be previewed. Download it to open it with its password.",
  invalid: "This PDF couldn't be read. It may be damaged.",
  unavailable: "This PDF couldn't be shown here.",
};

function PdfPreview({
  attachment,
  channelId,
  onDownload,
}: {
  attachment: ViewerAttachment;
  channelId: string;
  onDownload: () => void;
}) {
  const cache = useContext(ViewerCacheCtx);
  const loaded = useDecrypted(
    attachment,
    channelId,
    cache.files,
    `viewer-pdf-${attachment.id}`,
    keepBytes,
    keepBytes,
  );
  const [failure, setFailure] = useState<PdfFailure | null>(null);
  const onFail = useCallback((why: PdfFailure) => setFailure(why), []);

  if (loaded.state === 'loading') return <Status>Decrypting…</Status>;
  if (loaded.state === 'error' || failure)
    return (
      <NoPreview
        attachment={attachment}
        message={
          failure ? PDF_FAILURES[failure] : "Couldn't decrypt this file."
        }
        onDownload={onDownload}
      />
    );
  return (
    <Body className="flex h-[calc(100dvh-13rem)] w-[min(64rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-lg border border-border bg-bg-base text-left">
      <Suspense
        fallback={
          <p className="m-auto animate-pulse text-sm text-text-muted">
            Loading the PDF viewer…
          </p>
        }
      >
        <PdfDocument data={loaded.value} onFail={onFail} />
      </Suspense>
    </Body>
  );
}

// --- Entry ----------------------------------------------------------------------

export default function FilePreview({
  attachment,
  channelId,
  plan,
  onDownload,
}: {
  attachment: ViewerAttachment;
  channelId: string;
  plan: Exclude<PreviewPlan, { kind: 'image' }>;
  onDownload: () => void;
}) {
  if (plan.kind === 'text')
    return (
      <TextPreview
        attachment={attachment}
        channelId={channelId}
        plan={plan}
        onDownload={onDownload}
      />
    );
  if (plan.kind === 'pdf')
    return (
      <PdfPreview
        attachment={attachment}
        channelId={channelId}
        onDownload={onDownload}
      />
    );
  if (plan.kind === 'none')
    return (
      <NoPreview
        attachment={attachment}
        message={
          plan.reason === 'blocked'
            ? "Programs and installers aren't previewed. Download it only if you trust the sender."
            : "This file type can't be previewed."
        }
        onDownload={onDownload}
      />
    );
  return (
    <MediaPreview
      attachment={attachment}
      channelId={channelId}
      plan={plan}
      onDownload={onDownload}
    />
  );
}
