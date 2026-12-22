/**
 * One MediaQueryList per query for the whole app, in the shape
 * useSyncExternalStore takes: hooks read by every name or menu trigger on
 * screen would otherwise build a list (and a listener) per call.
 */
export function mediaQueryStore(media: string) {
  let mql: MediaQueryList | undefined;
  const query = () => {
    mql ??= window.matchMedia(media);
    return mql;
  };
  return {
    subscribe(callback: () => void): () => void {
      const list = query();
      list.addEventListener('change', callback);
      return () => list.removeEventListener('change', callback);
    },
    getSnapshot: (): boolean => query().matches,
  };
}
