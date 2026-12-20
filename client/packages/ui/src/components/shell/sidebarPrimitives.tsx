/**
 * Shared geometry and states for the sidebar: channel, DM and participant
 * rows, section headers, the server rail and the small icon buttons on them.
 *
 * The grid, in px (desktop; touch sizes below the md breakpoint):
 * - A row is 32 tall (44 touch) with an 8 inset on both sides.
 * - The leading slot is 20 wide, then an 8 gap, so names start 36 in.
 *   Voice participants indent their 20px avatar to that 36, under the name.
 * - Trailing slots are 20px boxes ending 8 in from the right, so gears,
 *   "+" buttons and status icons line up in one column on every row.
 *
 * Row background comes from --row-bg, so anything drawn over the row (the
 * private-channel lock) can knock out with exactly the row's colour.
 */
import {
  BellSimpleSlashIcon,
  CaretDownIcon,
  type Icon,
} from '@phosphor-icons/react';
import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import { forwardRef } from 'react';

/**
 * Keyboard focus ring drawn inside the element, so a scroll edge or the next
 * row can't cover it. Important because the global :focus-visible rule in
 * index.css is unlayered and would beat a plain utility.
 */
export const FOCUS_INSET = 'focus-visible:outline-offset-[-2px]!';

/** What every sidebar row shares; sizes and left inset come on top. */
const ROW_BASE = `group/row relative flex w-full min-w-0 items-center gap-2 rounded-md pr-2 bg-(--row-bg) transition-colors ${FOCUS_INSET}`;

/** A channel, DM or list row. Pair with rowState(). */
export const ROW = `${ROW_BASE} pl-2 h-hit max-md:h-hit-touch text-base`;

/** A voice participant: shorter, its avatar indented under the channel name. */
export const PARTICIPANT_ROW = `${ROW_BASE} pl-9 h-7 max-md:h-9 text-sm`;

/**
 * Hover, selected and unread, one system for every row:
 * hover is a subtle lift, selected a clearly stronger fill plus full text
 * (and an accent icon), unread full text plus a semibold name.
 */
export function rowState({
  active,
  unread = false,
}: {
  active: boolean;
  unread?: boolean;
}): string {
  if (active) return '[--row-bg:var(--color-bg-tertiary)] text-text';
  return `[--row-bg:var(--color-bg-overlay)] hover:[--row-bg:var(--color-bg-surface)] ${
    unread ? 'text-text' : 'text-text-muted hover:text-text'
  }`;
}

/** Muted rows fade; the selected row never does. */
export const MUTED = 'opacity-45';

/** 20px leading slot for a row's channel icon. */
export function RowIcon({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={`relative flex size-5 shrink-0 items-center justify-center ${className}`}
    >
      {children}
    </span>
  );
}

/** Size of a channel-type glyph in its RowIcon. */
export const ROW_ICON_SIZE = 18;
/** Size of every trailing glyph: indicators, gears, "+". */
export const TRAILING_ICON_SIZE = 14;

/** The trailing cluster: indicators, badge, then any row button, 4px apart. */
export function Trailing({ children }: { children: ReactNode }) {
  return <span className="flex shrink-0 items-center gap-1">{children}</span>;
}

/**
 * A row button that only shows on hover or keyboard focus (or always, when
 * pinned). Hidden, it takes no room, so names aren't cut short for it.
 */
export function HoverReveal({
  pinned,
  children,
}: {
  pinned: boolean;
  children: ReactNode;
}) {
  return (
    <span
      className={
        pinned
          ? 'flex'
          : 'hidden group-hover/row:flex group-focus-visible/row:flex'
      }
    >
      {children}
    </span>
  );
}

/** A status glyph in a trailing slot, named for screen readers. */
export function RowIndicator({
  icon: Glyph,
  label,
  className = 'text-text-subtle',
}: {
  icon: Icon;
  label: string;
  className?: string;
}) {
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={`flex size-5 shrink-0 items-center justify-center ${className}`}
    >
      <Glyph size={TRAILING_ICON_SIZE} aria-hidden="true" />
    </span>
  );
}

/**
 * A 12px badge on the corner of a leading icon (the private-channel lock,
 * the voice bar's encryption lock). className supplies the knock-out ground.
 */
export function CornerBadge({
  icon: Glyph,
  label,
  className,
}: {
  icon: Icon;
  label: string;
  className: string;
}) {
  return (
    <span
      role="img"
      aria-label={label}
      className={`absolute -bottom-0.5 -right-0.5 flex size-3 items-center justify-center rounded-full ${className}`}
    >
      <Glyph size={9} weight="fill" aria-hidden="true" />
    </span>
  );
}

export function mentionsLabel(count: number): string {
  return count === 1 ? '1 mention' : `${count} mentions`;
}

const UNREAD_LABEL = 'Unread messages';

/**
 * What a channel row shows after its name: the number of mentions. Other
 * unread messages show in the name itself (rowState), which only needs saying
 * to screen readers.
 */
export function UnreadMark({
  unread,
  mentions,
}: {
  unread: boolean;
  mentions: number;
}) {
  if (mentions > 0) {
    return <CountBadge count={mentions} label={mentionsLabel(mentions)} />;
  }
  return unread ? <span className="sr-only">{UNREAD_LABEL}</span> : null;
}

/** The badge on the corner of a server rail tile. */
function RailBadge({
  id,
  label,
  children,
}: {
  id?: string;
  label: string;
  children: ReactNode;
}) {
  return (
    <span
      id={id}
      role="img"
      aria-label={label}
      className="pointer-events-none absolute -bottom-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-bold leading-none text-black ring-2 ring-bg-overlay"
    >
      {children}
    </span>
  );
}

/** A number on the corner of a server rail tile. */
export function RailCount({
  id,
  count,
  max,
  label,
}: {
  id?: string;
  count: number;
  max: number;
  label: string;
}) {
  return (
    <RailBadge id={id} label={label}>
      {count > max ? `${max}+` : count}
    </RailBadge>
  );
}

/**
 * What a server's rail tile shows: the number of mentions, else the same badge
 * with a dot for other unread messages. `id` lets the tile's button name it as
 * its description.
 */
export function RailUnreadMark({
  id,
  unread,
  mentions,
}: {
  id: string;
  unread: boolean;
  mentions: number;
}) {
  if (mentions > 0) {
    return (
      <RailCount
        id={id}
        count={mentions}
        max={99}
        label={mentionsLabel(mentions)}
      />
    );
  }
  if (!unread) return null;
  return (
    <RailBadge id={id} label={UNREAD_LABEL}>
      <span className="size-1.5 rounded-full bg-black" />
    </RailBadge>
  );
}

/** Unread / request count pill. */
export function CountBadge({
  count,
  tone = 'accent',
  label,
}: {
  count: number;
  tone?: 'accent' | 'danger';
  label: string;
}) {
  return (
    <span
      role="img"
      aria-label={label}
      className={`flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-xs font-bold leading-none ${
        tone === 'danger' ? 'bg-error text-white' : 'bg-accent text-black'
      }`}
    >
      {count >= 1000 ? '999+' : count}
    </span>
  );
}

const ICON_BUTTON_SIZE = {
  /** In a row or section header: a 20px trailing slot (32px touch). */
  row: { box: 'size-5 max-md:size-8', glyph: 'size-3.5 max-md:size-4' },
  /** Server header actions: the same 20px column, a 16px glyph (36px touch). */
  header: { box: 'size-5 max-md:size-9', glyph: 'size-4 max-md:size-5' },
} as const;

type IconButtonProps = ComponentPropsWithoutRef<'button'> & {
  icon: Icon;
  label: string;
  size?: keyof typeof ICON_BUTTON_SIZE;
  /** Colours when the button sits on a banner image instead of the sidebar. */
  onImage?: boolean;
};

/**
 * Square icon button for the sidebar. The label is both the accessible name
 * and the tooltip, so the two can't disagree.
 */
export const SidebarIconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
  function SidebarIconButton(
    { icon: Glyph, label, size = 'row', onImage, className = '', ...rest },
    ref,
  ) {
    const tone = onImage
      ? 'text-white/70 hover:bg-white/10 hover:text-white'
      : 'text-text-subtle hover:bg-bg-hover hover:text-text';
    const { box, glyph } = ICON_BUTTON_SIZE[size];
    return (
      <button
        ref={ref}
        type="button"
        aria-label={label}
        title={label}
        className={`flex shrink-0 items-center justify-center rounded-sm transition-colors focus-visible:outline-offset-0! disabled:pointer-events-none disabled:opacity-40 ${box} ${tone} ${className}`}
        {...rest}
      >
        <Glyph className={glyph} aria-hidden="true" />
      </button>
    );
  },
);

/**
 * Shared style for the speaking indicator on avatars (footer and voice
 * participants alike).
 */
export const SPEAKING_RING =
  'ring-2 ring-success shadow-[0_0_6px] shadow-success/40';

/** Section label typography: categories, Text / Voice, Direct Messages. */
const SECTION_LABEL = 'truncate text-xs font-semibold uppercase';

/**
 * Header over a group of rows: a caret (when collapsible), the label, then
 * actions in the trailing column. hoverActions take no space until the header
 * is hovered or focused, so the label isn't truncated for a hidden button.
 * Without `collapsed`, the label button just runs onClick.
 */
export const SectionHeader = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<'div'> & {
    label: string;
    /** Omit for a header that doesn't collapse (no caret). */
    collapsed?: boolean;
    onToggle: () => void;
    /** Drop-target highlight while a channel is dragged over. */
    isTarget?: boolean;
    muted?: boolean;
    hoverActions?: ReactNode;
    actions?: ReactNode;
  }
>(function SectionHeader(
  {
    label,
    collapsed,
    onToggle,
    isTarget,
    muted,
    hoverActions,
    actions,
    className = '',
    ...rest
  },
  ref,
) {
  // ...rest carries the context-menu trigger's handlers when this is
  // ObjectMenu's child (Radix Slot merges them into these props).
  return (
    <div
      ref={ref}
      {...rest}
      className={`group/header flex h-7 max-md:h-9 items-center gap-1 rounded-md px-2 ${
        isTarget ? 'bg-accent/15 ring-1 ring-accent' : ''
      } ${className}`}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={collapsed === undefined ? undefined : !collapsed}
        className={`flex h-full min-w-0 flex-1 items-center gap-1 rounded-sm text-left text-text-subtle transition-colors hover:text-text-muted ${FOCUS_INSET}`}
      >
        {collapsed !== undefined && (
          <CaretDownIcon
            size={12}
            className={`shrink-0 transition-transform ${collapsed ? '-rotate-90' : ''}`}
            aria-hidden="true"
          />
        )}
        <span className={SECTION_LABEL}>{label}</span>
        {muted && (
          <BellSimpleSlashIcon
            size={12}
            className="shrink-0"
            role="img"
            aria-label="Muted"
          />
        )}
      </button>
      {hoverActions && (
        <div className="hidden items-center gap-1 group-focus-within/header:flex group-hover/header:flex">
          {hoverActions}
        </div>
      )}
      {actions}
    </div>
  );
});
