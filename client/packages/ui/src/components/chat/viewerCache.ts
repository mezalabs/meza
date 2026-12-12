import { createContext } from 'react';
import type { DecodedText } from '../../utils/filePreview.ts';

/**
 * Decrypted results kept for one viewer session, so swiping back to an item
 * is instant. Blob URLs here hold one reference each, released (and the maps
 * cleared) when the viewer closes.
 */
export interface ViewerCache {
  urls: Map<string, string>;
  texts: Map<string, DecodedText>;
  /** Decrypted bytes, for viewers (PDF) that parse the file themselves */
  files: Map<string, Uint8Array>;
}

export const ViewerCacheCtx = createContext<ViewerCache>({
  urls: new Map(),
  texts: new Map(),
  files: new Map(),
});
