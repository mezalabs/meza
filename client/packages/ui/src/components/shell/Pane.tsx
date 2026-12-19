import { useDraggable } from '@dnd-kit/core';
import type { DropPosition } from '@meza/core';
import { getMediaURL, useAuthStore } from '@meza/core';
import {
  ChatIcon,
  GearIcon,
  IconContext,
  PushPinIcon,
  UsersThreeIcon,
  XIcon,
} from '@phosphor-icons/react';
import { type ReactNode, useMemo, useState } from 'react';
import { DropZoneOverlay } from './PaneSlot.tsx';
import {
  CHROME_ATTR,
  PaneChromeContext,
  useOverlayChrome,
} from './paneChrome.ts';

// Overlay tones are white for any content; the plain header uses the theme.
const OVERLAY_TONE = {
  server: 'text-white/85 hover:text-white',
  subtle: 'text-white/70',
  label: 'text-white',
  button: 'text-white/85 hover:bg-white/15 hover:text-white',
};
// Line icons, as in the sidebar, so the header's chrome recedes behind the
// content.
const HEADER_ICONS = { weight: 'regular' } as const;
const PLAIN_TONE = {
  server: 'text-text-subtle hover:text-text',
  subtle: 'text-text-subtle',
  label: 'text-text',
  button: 'text-text-subtle hover:bg-bg-tertiary hover:text-text',
};

interface PaneProps {
  label?: string;
  icon?: ReactNode;
  focused?: boolean;
  showClose?: boolean;
  onClose?: () => void;
  onFocus?: () => void;
  children?: ReactNode;
  paneId?: string;
  serverName?: string;
  serverIconUrl?: string;
  onServerClick?: () => void;
  onToggleMembers?: () => void;
  showMembers?: boolean;
  onTogglePins?: () => void;
  showPins?: boolean;
  onOpenChannelSettings?: () => void;
  isDragSource?: boolean;
  dropZone?: DropPosition | null;
  dragDisabled?: boolean;
  /** Extra toolbar items rendered before the close button. */
  extraToolbar?: ReactNode;
  /**
   * Float the header over the content behind a scrim, auto-hiding like a
   * video player's controls, so media fills the whole pane.
   */
  overlayHeader?: boolean;
}

export function Pane({
  label = 'Empty',
  icon = '#',
  focused = false,
  showClose = false,
  onClose,
  onFocus,
  children,
  paneId,
  serverName,
  serverIconUrl,
  onServerClick,
  onToggleMembers,
  showMembers,
  onTogglePins,
  showPins,
  onOpenChannelSettings,
  isDragSource = false,
  dropZone,
  dragDisabled = false,
  extraToolbar,
  overlayHeader = false,
}: PaneProps) {
  const [iconHovered, setIconHovered] = useState(false);
  // Re-render when the session's tokens change.
  useAuthStore((s) => s.accessToken);
  // Only ever one of our own media objects: the URL carries the media
  // credential, so a server-supplied value must not pick the host.
  const iconId = serverIconUrl?.match(/^\/media\/([0-9A-Za-z]+)$/)?.[1];
  const iconSrc = iconId ? getMediaURL(iconId, !iconHovered) : undefined;

  const {
    listeners: dragListeners,
    setNodeRef: setDragRef,
    isDragging,
  } = useDraggable({
    id: `drag-${paneId}`,
    data: { type: 'pane' as const, paneId },
    disabled: dragDisabled,
  });

  const chrome = useOverlayChrome(overlayHeader, focused);
  const { shown, setPinned } = chrome;
  const chromeContext = useMemo(
    () => ({ shown: overlayHeader ? shown : null, setPinned }),
    [overlayHeader, shown, setPinned],
  );
  const hidden = overlayHeader && !shown;
  const tone = overlayHeader ? OVERLAY_TONE : PLAIN_TONE;
  const fade = `transition-opacity duration-200 motion-reduce:transition-none ${
    hidden ? 'pointer-events-none opacity-0' : 'opacity-100'
  }`;

  return (
    <section
      className={`group/pane relative flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden rounded-pane border transition-colors ${
        focused ? 'border-border-pane-focus' : 'border-border-pane'
      } ${isDragSource ? 'opacity-40' : ''} ${hidden ? 'cursor-none' : ''}`}
      aria-label={label}
      {...chrome.handlers}
      onPointerDown={(e) => {
        chrome.handlers?.onPointerDown(e);
        onFocus?.();
      }}
    >
      {overlayHeader && (
        // Scrim: a dark fade plus a blur masked to fade out with it. Its own
        // opacity, not a shared parent's, so the backdrop blur keeps working.
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-x-0 top-0 z-[5] h-20 bg-linear-to-b from-black/60 via-black/25 to-transparent backdrop-blur-md [mask-image:linear-gradient(to_bottom,black_40%,transparent)] ${fade}`}
        />
      )}
      {/* Header bar. A pointer-only drag handle, so dnd-kit's attributes stay
          off: they would make it a button, named after the pane and holding the
          toolbar's buttons, that takes focus but does nothing from the keyboard. */}
      <div
        ref={setDragRef}
        {...dragListeners}
        {...(overlayHeader && { [CHROME_ATTR]: '' })}
        className={`flex h-9 flex-shrink-0 items-center gap-2 px-3 text-xs ${
          overlayHeader
            ? `absolute inset-x-0 top-0 z-[5] [text-shadow:0_1px_2px_rgb(0_0_0/0.6)] [&_svg]:drop-shadow-[0_1px_1px_rgb(0_0_0/0.5)] ${fade}`
            : 'bg-bg-base'
        } ${dragDisabled ? '' : isDragging ? 'cursor-grabbing' : 'cursor-grab'}`}
      >
        <IconContext.Provider value={HEADER_ICONS}>
          {serverName && (
            <>
              <button
                type="button"
                className={`flex items-center gap-2 truncate transition-colors ${tone.server}`}
                onMouseEnter={() => setIconHovered(true)}
                onMouseLeave={() => setIconHovered(false)}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onServerClick?.();
                }}
              >
                {iconSrc ? (
                  <img
                    src={iconSrc}
                    alt={serverName}
                    className="h-4 w-4 rounded-xs object-cover flex-shrink-0"
                  />
                ) : (
                  <span className="flex h-4 w-4 items-center justify-center rounded-xs bg-bg-tertiary text-[9px] font-bold text-text flex-shrink-0">
                    {serverName.charAt(0).toUpperCase()}
                  </span>
                )}
                {serverName}
              </button>
              <span className={tone.subtle}>/</span>
            </>
          )}
          <span className={tone.subtle}>{icon}</span>
          <span
            className={`flex-1 truncate font-medium transition-colors ${
              focused || overlayHeader ? tone.label : 'text-text-muted'
            }`}
          >
            {label}
          </span>
          {/* Sizes every toolbar button, extraToolbar's included: 16px icons in
            28px targets. An unfocused pane's toolbar recedes until the pointer
            or keyboard reaches the pane. */}
          <div
            className={`flex items-center transition-opacity [&_button]:p-1.5 [&_svg]:size-4 ${
              focused
                ? ''
                : 'opacity-0 group-hover/pane:opacity-100 focus-within:opacity-100'
            }`}
            role="toolbar"
          >
            {onOpenChannelSettings && (
              <button
                type="button"
                className={`rounded-md transition-colors ${tone.button}`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenChannelSettings();
                }}
                aria-label="Channel settings"
                title="Channel settings"
              >
                <GearIcon aria-hidden="true" />
              </button>
            )}
            {onTogglePins && (
              <button
                type="button"
                className={`rounded-md transition-colors ${
                  showPins ? 'text-accent hover:text-accent-hover' : tone.button
                }`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onTogglePins();
                }}
                aria-label={
                  showPins ? 'Hide pinned messages' : 'Show pinned messages'
                }
              >
                <PushPinIcon aria-hidden="true" />
              </button>
            )}
            {onToggleMembers && (
              <button
                type="button"
                className={`rounded-md transition-colors ${
                  showMembers
                    ? 'text-accent hover:text-accent-hover'
                    : tone.button
                }`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleMembers();
                }}
                aria-label={showMembers ? 'Hide members' : 'Show members'}
              >
                <UsersThreeIcon aria-hidden="true" />
              </button>
            )}
            {extraToolbar}
            {showClose && (
              <button
                type="button"
                className={`rounded-md ${tone.button}`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onClose?.();
                }}
                aria-label={`Close ${label}`}
              >
                <XIcon aria-hidden="true" />
              </button>
            )}
          </div>
        </IconContext.Provider>
      </div>

      {/* Content */}
      <div className="flex flex-1 flex-col min-h-0 overflow-hidden bg-bg-base">
        <PaneChromeContext.Provider value={chromeContext}>
          {children ?? (
            <div className="flex flex-1 items-center justify-center">
              <EmptyState />
            </div>
          )}
        </PaneChromeContext.Provider>
      </div>

      {/* Drop zone overlay */}
      {dropZone && <DropZoneOverlay zone={dropZone} />}
    </section>
  );
}

function EmptyState() {
  return (
    <div className="flex flex-col items-center gap-3 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-bg-surface">
        <ChatIcon size={24} className="text-text-subtle" aria-hidden="true" />
      </div>
      <p className="text-sm text-text-muted">
        Select a channel to start chatting
      </p>
    </div>
  );
}
