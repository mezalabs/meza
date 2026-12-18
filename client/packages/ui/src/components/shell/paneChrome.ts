import {
  createContext,
  type FocusEvent,
  type PointerEvent,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';

/** How long an overlay header stays up after the pointer last moved. */
const CHROME_HIDE_MS = 2000;

/** Marks chrome the pointer can rest on without it fading out. */
export const CHROME_ATTR = 'data-pane-chrome';

interface PaneChrome {
  /** Whether the overlay chrome is up; null outside an overlay-header pane. */
  shown: boolean | null;
  setPinned: (pinned: boolean) => void;
}

export const PaneChromeContext = createContext<PaneChrome>({
  shown: null,
  setPinned: () => {},
});

/** The overlay chrome's visibility, for controls that should fade with it. */
export function usePaneChromeShown(): boolean | null {
  return useContext(PaneChromeContext).shown;
}

/** Keeps the pane's overlay header up while `pinned`, e.g. before the first frame. */
export function usePinPaneChrome(pinned: boolean) {
  const { setPinned } = useContext(PaneChromeContext);
  useEffect(() => {
    setPinned(pinned);
    return () => setPinned(false);
  }, [pinned, setPinned]);
}

function onChrome(target: EventTarget) {
  return target instanceof Element && !!target.closest(`[${CHROME_ATTR}]`);
}

/**
 * Video-player style auto-hide: up on pointer move, fading after
 * CHROME_HIDE_MS still, unless the pointer rests on the chrome, a keyboard
 * focus ring is inside, or content pinned it. Touch toggles it per tap.
 */
export function useOverlayChrome(enabled: boolean, focused: boolean) {
  const [active, setActive] = useState(true);
  const [pinned, setPinned] = useState(false);
  const [focusVisible, setFocusVisible] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Set for the press that focuses the pane, so the focus reveal below
  // doesn't override what that press decided.
  const pressing = useRef(false);

  const reveal = useCallback((autoHide: boolean) => {
    clearTimeout(timer.current);
    setActive(true);
    if (autoHide) {
      timer.current = setTimeout(() => setActive(false), CHROME_HIDE_MS);
    }
  }, []);

  const hide = useCallback(() => {
    clearTimeout(timer.current);
    setActive(false);
  }, []);

  // Up for a moment on mount and whenever the pane takes focus by keyboard.
  useEffect(() => {
    if (enabled) reveal(true);
  }, [enabled, reveal]);
  useEffect(() => {
    if (enabled && focused && !pressing.current) reveal(true);
  }, [enabled, focused, reveal]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const handlers = {
    onPointerMove: (e: PointerEvent) => {
      if (e.pointerType !== 'touch') reveal(!onChrome(e.target));
    },
    onPointerLeave: (e: PointerEvent) => {
      if (e.pointerType !== 'touch') hide();
    },
    onPointerDown: (e: PointerEvent) => {
      pressing.current = true;
      setTimeout(() => {
        pressing.current = false;
      });
      if (e.pointerType !== 'touch') reveal(!onChrome(e.target));
      else if (!active) reveal(false);
      else if (!onChrome(e.target)) hide();
    },
    onFocus: (e: FocusEvent) =>
      setFocusVisible(e.target.matches(':focus-visible')),
    onBlur: () => setFocusVisible(false),
  };

  return {
    shown: active || pinned || focusVisible,
    setPinned,
    handlers: enabled ? handlers : undefined,
  };
}
