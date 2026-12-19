// Free of `electron` imports at run time, so Vitest (node) can load it.

import type { DesktopCapturerSource, SourcesOptions } from 'electron';

type ScreenSourceType = 'screen' | 'window';

export interface ListedSource {
  id: string;
  name: string;
  /** Base64 JPEG; empty when not asked for, or when the capture failed. */
  thumbnail: string;
}

/** What starting a capture needs, without the thumbnail's memory. */
export type CapturableSource = Pick<DesktopCapturerSource, 'id' | 'name'>;

interface Deps {
  getSources: (options: SourcesOptions) => Promise<DesktopCapturerSource[]>;
  /** Media source ids of the app's own windows, which the picker leaves out. */
  ownWindowIds: () => string[];
  thumbnailSize: () => { width: number; height: number };
  log: (line: string) => void;
}

const ALL_TYPES: readonly ScreenSourceType[] = ['screen', 'window'];

/** What to list. Anything left out or invalid means everything. */
function parseOptions(input: unknown): {
  types: ScreenSourceType[];
  thumbnails: boolean;
} {
  const { types, thumbnails } = (input ?? {}) as Record<string, unknown>;
  const asked = ALL_TYPES.filter(
    (type) => Array.isArray(types) && types.includes(type),
  );
  return {
    types: asked.length > 0 ? asked : [...ALL_TYPES],
    thumbnails: thumbnails !== false,
  };
}

/** `window:123:0` and `window:123:1` are the same window. */
function withoutProcessPart(id: string): string {
  return id.split(':', 2).join(':');
}

/**
 * The screens and windows the picker offers, remembered to check what the page
 * then selects.
 *
 * Listing names is quick. Thumbnails are not: every window is captured in
 * turn, and Electron 45 holds back the whole list for up to 3 seconds while
 * any source has none (kDesktopCapturerReadyTimeout). So the page lists names
 * first, then asks for the thumbnails of screens and windows separately.
 */
export class ScreenSources {
  private known: CapturableSource[] = [];

  constructor(private readonly deps: Deps) {}

  async list(input?: unknown): Promise<ListedSource[]> {
    const { types, thumbnails } = parseOptions(input);
    const what = `${types.join('+')} ${thumbnails ? 'thumbnails' : 'names'}`;
    const start = performance.now();
    const since = (from: number) => Math.round(performance.now() - from);
    try {
      const capture = this.deps.getSources({
        types,
        thumbnailSize: thumbnails
          ? this.deps.thumbnailSize()
          : { width: 0, height: 0 },
      });
      // What getSources did before returning its promise held up the main
      // process; the rest of the capture runs on threads of its own.
      const blocked = since(start);
      const all = await capture;
      const captured = since(start);

      const own = new Set(this.deps.ownWindowIds().map(withoutProcessPart));
      const sources = all.filter((s) => !own.has(withoutProcessPart(s.id)));
      // Listing part of the types only fills in thumbnails. It is slow, and
      // Electron answers it from a capture already running for an earlier
      // picker, so it can be older than the names on screen.
      if (types.length === ALL_TYPES.length) {
        this.known = sources.map(({ id, name }) => ({ id, name }));
      }

      const encodeStart = performance.now();
      const listed = sources.map((s) => ({
        id: s.id,
        name: s.name,
        thumbnail:
          !thumbnails || s.thumbnail.isEmpty()
            ? ''
            : s.thumbnail.toJPEG(80).toString('base64'),
      }));
      const missing = thumbnails
        ? `, ${listed.filter((s) => !s.thumbnail).length} without a thumbnail`
        : '';
      this.deps.log(
        `getSources ${what}: ${listed.length} sources${missing}, ` +
          `capture ${captured} ms (main process blocked ${blocked} ms), ` +
          `encode ${since(encodeStart)} ms`,
      );
      return listed;
    } catch (err) {
      this.deps.log(
        `getSources ${what}: failed after ${since(start)} ms: ${String(err)}`,
      );
      return [];
    }
  }

  /** A source from the latest full list, by id. */
  find(id: string): CapturableSource | undefined {
    return this.known.find((s) => s.id === id);
  }
}
