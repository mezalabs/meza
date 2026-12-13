import { DotsThreeIcon } from '@phosphor-icons/react';
import * as ContextMenu from '@radix-ui/react-context-menu';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  type ComponentType,
  type ReactElement,
  type ReactNode,
  useCallback,
  useMemo,
  useState,
} from 'react';
import { sheetClass } from '../components/spaces/SpaceDialogs.tsx';
import { useCoarsePointer } from '../hooks/useCoarsePointer.ts';
import { useLongPress } from '../hooks/useLongPress.ts';
import { MenuSurfaceContext, menuContentClass } from './MenuView.tsx';
import {
  isEditableTarget,
  nativeMenuFacts,
  wantsNativeMenu,
} from './nativeMenu.ts';
import type { MenuSurface } from './types.ts';

/**
 * A menu body: a component that reads what it needs from the stores, builds
 * its entries and returns a MenuView. It renders only while the menu is open,
 * so a long list of rows costs nothing until one is right-clicked.
 */
export type MenuBody<P> = ComponentType<P>;

/**
 * Runs before the trigger's own handler. A right-click in a text field or on
 * selected text is left to the platform's menu (Cut / Copy / Paste): stopping
 * it here keeps Radix from calling preventDefault on it, so the browser or
 * the desktop app's edit menu shows instead of the object's.
 */
function yieldToNativeMenu(e: React.MouseEvent) {
  if (wantsNativeMenu(nativeMenuFacts(e.target))) e.stopPropagation();
}

// A right-click menu has no `open` prop; Escape is how Radix closes it.
function closeContextMenu() {
  document.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
  );
}

/**
 * Gives `children` an object's menu: right-click on desktop, long-press on
 * touch, which opens the same entries as a bottom sheet.
 */
export function ObjectMenu<P extends object>({
  body: Body,
  props,
  children,
  disabled,
  onOpenChange,
}: {
  body: MenuBody<P>;
  props: P;
  /** One element; it receives the trigger's handlers. */
  children: ReactElement;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const touch = useCoarsePointer();
  const [sheetOpen, setSheetOpen] = useState(false);
  const openSheet = useCallback(() => {
    if (disabled) return;
    setSheetOpen(true);
    onOpenChange?.(true);
  }, [disabled, onOpenChange]);
  // Disabled, it leaves the long-press to an ObjectMenu around it.
  const longPress = useLongPress(openSheet, { disabled });
  const popup = useMemo(
    () => ({ surface: 'context' as const, close: closeContextMenu }),
    [],
  );

  if (touch) {
    return (
      <>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: a display:contents wrapper listening for long-press; the child is the control */}
        <div
          className="contents"
          {...longPress}
          // Long-press is ours: no browser menu, no iOS callout. In a text
          // field it stays the platform's, for selecting and pasting.
          onContextMenu={(e) => {
            if (!isEditableTarget(e.target)) e.preventDefault();
          }}
        >
          {children}
        </div>
        <MenuSheet
          open={sheetOpen}
          onOpenChange={(o) => {
            setSheetOpen(o);
            onOpenChange?.(o);
          }}
        >
          <Body {...props} />
        </MenuSheet>
      </>
    );
  }

  return (
    <ContextMenu.Root onOpenChange={onOpenChange}>
      <ContextMenu.Trigger
        asChild
        disabled={disabled}
        onContextMenuCapture={yieldToNativeMenu}
      >
        {children}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className={menuContentClass} collisionPadding={8}>
          <MenuSurfaceContext.Provider value={popup}>
            <Body {...props} />
          </MenuSurfaceContext.Provider>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

/**
 * A "⋯" button opening an object's menu: a dropdown on desktop, the bottom
 * sheet on touch. The same body as its ObjectMenu.
 */
export function MoreMenu<P extends object>({
  body: Body,
  props,
  label,
  className = 'flex h-7 w-7 items-center justify-center rounded text-text-subtle hover:bg-bg-surface hover:text-text',
  icon,
  onOpenChange,
}: {
  body: MenuBody<P>;
  props: P;
  /** Accessible name, such as "More actions for alice". */
  label: string;
  className?: string;
  icon?: ReactNode;
  onOpenChange?: (open: boolean) => void;
}) {
  const touch = useCoarsePointer();
  const [open, setOpenState] = useState(false);
  const setOpen = useCallback(
    (o: boolean) => {
      setOpenState(o);
      onOpenChange?.(o);
    },
    [onOpenChange],
  );
  const close = useCallback(() => setOpen(false), [setOpen]);
  const dropdown = useMemo(
    () => ({ surface: 'dropdown' as MenuSurface, close }),
    [close],
  );
  const trigger = icon ?? (
    <DotsThreeIcon size={18} weight="bold" aria-hidden="true" />
  );

  if (touch) {
    return (
      <>
        <button
          type="button"
          className={className}
          aria-label={label}
          aria-haspopup="menu"
          onClick={() => setOpen(true)}
        >
          {trigger}
        </button>
        <MenuSheet open={open} onOpenChange={setOpen}>
          <Body {...props} />
        </MenuSheet>
      </>
    );
  }

  return (
    <DropdownMenu.Root open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger className={className} aria-label={label}>
        {trigger}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className={menuContentClass}
          align="end"
          sideOffset={4}
          collisionPadding={8}
        >
          <MenuSurfaceContext.Provider value={dropdown}>
            <Body {...props} />
          </MenuSurfaceContext.Provider>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** The touch surface: a bottom sheet holding a menu body. */
export function MenuSheet({
  open,
  onOpenChange,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const value = useMemo(() => ({ surface: 'sheet' as const, close }), [close]);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 animate-fade-in" />
        <Dialog.Content className={sheetClass} aria-describedby={undefined}>
          <div className="mx-auto -mt-2 mb-3 h-1 w-10 rounded-full bg-border md:hidden" />
          <MenuSurfaceContext.Provider value={value}>
            {open && children}
          </MenuSurfaceContext.Provider>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
