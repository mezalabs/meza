/**
 * Times how long dialogs take to open after a click, for ui-timing.log in the
 * desktop app. Does nothing on the web.
 */

export interface UiTiming {
  /** Logs the time from the click until now. */
  mark: (step: string) => void;
  /** The same, once what was just rendered is on screen. */
  markPainted: (step: string) => void;
}

/** Start timing from the click being handled, or from now without one. */
export function startUiTiming(name: string): UiTiming | undefined {
  const api = window.electronAPI?.uiTiming;
  if (!api) return undefined;
  const now = performance.now();
  // When the user clicked, which is earlier if the page was busy.
  const clicked = window.event?.timeStamp ?? now;
  const sinceClick = () => `${Math.round(performance.now() - clicked)} ms`;
  const pageWait = `${Math.round(now - clicked)} ms`;
  let mainWait = 'nothing yet';
  api.ping().then(
    () => {
      mainWait = `${Math.round(performance.now() - now)} ms`;
    },
    () => {},
  );
  const mark = (step: string) =>
    api.log(
      `${name}: ${step} ${sinceClick()} after the click ` +
        `(page busy ${pageWait}, main process answered in ${mainWait})`,
    );
  return {
    mark,
    markPainted: (step) =>
      requestAnimationFrame(() => requestAnimationFrame(() => mark(step))),
  };
}

let dialogPending = false;

/**
 * Time a file input's dialog. The page can't see the system's dialog, but the
 * window loses focus to it, so that is what gets timed. Clicks repeated while
 * waiting don't restart the clock.
 */
function timeFileDialog(input: HTMLInputElement): void {
  if (dialogPending) return;
  const timing = startUiTiming(`file dialog (accept "${input.accept}")`);
  if (!timing) return;
  dialogPending = true;
  const done = new AbortController();
  const stop = () => {
    dialogPending = false;
    done.abort();
  };
  const onBlur = () => {
    timing.mark('window lost focus');
    stop();
  };
  window.addEventListener('blur', onBlur, { signal: done.signal });
  input.addEventListener('cancel', stop, { signal: done.signal });
  input.addEventListener('change', stop, { signal: done.signal });
}

/** Open a file input's dialog, timing it in the desktop app. */
export function openFileDialog(input: HTMLInputElement | null): void {
  if (!input) return;
  timeFileDialog(input);
  input.click();
}
