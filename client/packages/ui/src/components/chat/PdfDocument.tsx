/**
 * PDF pages, drawn with pdf.js on this device. Loaded on demand by
 * FilePreview, which decrypts the file and handles failures.
 *
 * Only the page content is drawn. There is no annotation layer (so no links
 * or form fields), no text layer, no XFA forms, and no scripting: pdf.js runs
 * a PDF's JavaScript only in its separate scripting sandbox, which is never
 * loaded. Parsing happens in pdf.js's worker. The CMaps, fonts and image
 * decoders it asks for come from this build, not the network.
 */

import {
  MagnifyingGlassMinusIcon,
  MagnifyingGlassPlusIcon,
} from '@phosphor-icons/react';
import {
  AnnotationMode,
  GlobalWorkerOptions,
  getDocument,
  type PDFDocumentProxy,
  type RenderTask,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
// ?worker&url bundles it as a worker entry, emitted as .js (Electron's
// meza:// handler serves .mjs as octet-stream, which a module worker refuses).
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.mjs?worker&url';
import { useEffect, useRef, useState } from 'react';
import { pdfPageSize } from '../../utils/filePreview.ts';

export type PdfFailure = 'password' | 'invalid' | 'unavailable';

// --- Bundled data -----------------------------------------------------------------

function byName(urls: Record<string, string>): Map<string, string> {
  return new Map(
    Object.entries(urls).map(([path, url]) => [
      path.slice(path.lastIndexOf('/') + 1),
      url,
    ]),
  );
}

// no-inline: emit each file as an asset rather than base64 in this chunk.
const BUNDLED = {
  cMapUrl: byName(
    import.meta.glob<string>('../../../node_modules/pdfjs-dist/cmaps/*.bcmap', {
      query: '?url&no-inline',
      import: 'default',
      eager: true,
    }),
  ),
  standardFontDataUrl: byName(
    import.meta.glob<string>(
      '../../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}',
      { query: '?url&no-inline', import: 'default', eager: true },
    ),
  ),
  // JPEG 2000 and JBIG2 image decoders. qcms (colour management) is left
  // out: pdf.js only uses it when the worker fetches files itself.
  wasmUrl: byName(
    import.meta.glob<string>(
      [
        '../../../node_modules/pdfjs-dist/wasm/openjpeg.wasm',
        '../../../node_modules/pdfjs-dist/wasm/jbig2.wasm',
      ],
      { query: '?url&no-inline', import: 'default', eager: true },
    ),
  ),
};

/**
 * pdf.js's BinaryDataFactory, answering the worker's requests for CMaps,
 * fonts and wasm from the files bundled above. Anything else is refused.
 */
class BundledDataFactory {
  async fetch({
    kind,
    filename,
  }: {
    kind: string;
    filename: string;
  }): Promise<Uint8Array> {
    const url = BUNDLED[kind as keyof typeof BUNDLED]?.get(filename);
    if (!url) throw new Error(`No bundled PDF data: ${kind} ${filename}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Couldn't load ${filename}: ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
}

function failureOf(err: unknown): PdfFailure {
  const name = (err as { name?: unknown } | null)?.name;
  if (name === 'PasswordException') return 'password';
  if (name === 'InvalidPDFException') return 'invalid';
  return 'unavailable';
}

// --- Pages ------------------------------------------------------------------------

type Size = { width: number; height: number };

/**
 * One page. Its box is always laid out, so the scrollbar is right, but its
 * canvas exists only while the page is near the visible area, and is emptied
 * as it goes, so a long PDF doesn't hold every page in memory.
 */
function PdfPage({
  doc,
  number,
  cssWidth,
  guess,
  root,
}: {
  doc: PDFDocumentProxy;
  number: number;
  cssWidth: number;
  guess: Size;
  root: HTMLElement | null;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);
  const [size, setSize] = useState<Size | null>(null);

  useEffect(() => {
    const box = boxRef.current;
    if (!box || !root) return;
    const observer = new IntersectionObserver(
      // Several changes can arrive at once; the last is the current one.
      (entries) =>
        setNear(entries[entries.length - 1]?.isIntersecting ?? false),
      { root, rootMargin: '150% 0px' },
    );
    observer.observe(box);
    return () => observer.disconnect();
  }, [root]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!near || !canvas || cssWidth <= 0) return;
    let task: RenderTask | null = null;
    let stopped = false;
    doc
      .getPage(number)
      .then((page) => {
        if (stopped) return;
        const base = page.getViewport({ scale: 1 });
        setSize({ width: base.width, height: base.height });
        const fit = pdfPageSize(base, cssWidth, window.devicePixelRatio);
        canvas.width = Math.floor(fit.cssWidth * fit.outputScale);
        canvas.height = Math.floor(fit.cssHeight * fit.outputScale);
        task = page.render({
          canvas,
          viewport: page.getViewport({ scale: fit.scale }),
          transform:
            fit.outputScale === 1
              ? undefined
              : [fit.outputScale, 0, 0, fit.outputScale, 0, 0],
          annotationMode: AnnotationMode.DISABLE,
        });
        // Cancelled, or a damaged page: it stays blank.
        return task.promise;
      })
      .catch(() => {});
    return () => {
      stopped = true;
      task?.cancel();
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [doc, number, cssWidth, near]);

  const shape = size ?? guess;
  return (
    <div
      ref={boxRef}
      role="img"
      aria-label={`Page ${number}`}
      className="mx-auto mb-4 bg-white shadow-md last:mb-0"
      style={{
        width: cssWidth,
        height: (cssWidth * shape.height) / shape.width,
      }}
    >
      {near && <canvas ref={canvasRef} className="block h-full w-full" />}
    </div>
  );
}

// --- Document ---------------------------------------------------------------------

const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
/** Horizontal padding of the scroller (p-4), kept out of the fit width */
const PADDING = 32;

export interface PdfDocumentProps {
  data: Uint8Array;
  onFail: (why: PdfFailure) => void;
}

export default function PdfDocument({ data, onFail }: PdfDocumentProps) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [first, setFirst] = useState<Size | null>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [fitWidth, setFitWidth] = useState(0);
  const [zoom, setZoom] = useState(1);
  const onFailRef = useRef(onFail);
  onFailRef.current = onFail;

  useEffect(() => {
    GlobalWorkerOptions.workerSrc = workerUrl;
    let live = true;
    const task = getDocument({
      // pdf.js transfers the buffer to its worker, which detaches it: give
      // it a copy so the cached bytes survive for the next time.
      data: data.slice(),
      BinaryDataFactory: BundledDataFactory,
      useWorkerFetch: false,
      disableWorkerRendering: true,
      enableXfa: false,
    });
    task.promise
      .then(async (loaded) => {
        const page = await loaded.getPage(1);
        if (!live) return;
        const base = page.getViewport({ scale: 1 });
        setFirst({ width: base.width, height: base.height });
        setDoc(loaded);
      })
      .catch((err: unknown) => {
        if (live) onFailRef.current(failureOf(err));
      });
    return () => {
      live = false;
      setDoc(null);
      void task.destroy();
    };
  }, [data]);

  useEffect(() => {
    if (!scroller) return;
    const measure = () =>
      setFitWidth(Math.max(0, scroller.clientWidth - PADDING));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [scroller]);

  const cssWidth = Math.floor(fitWidth * zoom);
  const zoomIndex = ZOOMS.indexOf(zoom);
  const button =
    'rounded-md border border-border px-2 py-1 text-xs text-text-muted enabled:hover:text-text disabled:opacity-40';

  return (
    <>
      <div className="flex items-center gap-2 border-b border-border bg-bg-elevated px-3 py-2">
        <span className="mr-auto text-xs font-medium text-text-muted">
          PDF
          {doc && ` · ${doc.numPages} ${doc.numPages === 1 ? 'page' : 'pages'}`}
        </span>
        <button
          type="button"
          className={button}
          aria-label="Zoom out"
          disabled={zoomIndex <= 0}
          onClick={() => setZoom(ZOOMS[zoomIndex - 1] ?? zoom)}
        >
          <MagnifyingGlassMinusIcon size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={button}
          aria-pressed={zoom === 1}
          onClick={() => setZoom(1)}
        >
          Fit width
        </button>
        <button
          type="button"
          className={button}
          aria-label="Zoom in"
          disabled={zoomIndex >= ZOOMS.length - 1}
          onClick={() => setZoom(ZOOMS[zoomIndex + 1] ?? zoom)}
        >
          <MagnifyingGlassPlusIcon size={14} aria-hidden="true" />
        </button>
      </div>
      <section
        ref={setScroller}
        data-viewer-pan-x=""
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard scrollable
        tabIndex={0}
        aria-label="PDF pages"
        className="min-h-0 flex-1 overflow-auto overscroll-contain bg-bg-surface p-4"
      >
        {/* Pages wait for the width: laid out at zero height, they would
            all start out near the view and all be drawn. */}
        {doc && first && cssWidth > 0 ? (
          Array.from({ length: doc.numPages }, (_, i) => (
            <PdfPage
              // biome-ignore lint/suspicious/noArrayIndexKey: pages are numbered, never reordered
              key={i}
              doc={doc}
              number={i + 1}
              cssWidth={cssWidth}
              guess={first}
              root={scroller}
            />
          ))
        ) : (
          <p className="animate-pulse text-center text-sm text-text-muted">
            Opening…
          </p>
        )}
      </section>
    </>
  );
}
