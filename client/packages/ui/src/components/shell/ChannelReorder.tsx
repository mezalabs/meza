import type { Active, DragEndEvent, DragMoveEvent, Over } from '@dnd-kit/core';
import {
  DndContext,
  DragOverlay,
  MouseSensor,
  pointerWithin,
  TouchSensor,
  useDndMonitor,
  useDroppable,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import type { MoveTarget, PaneContent } from '@meza/core';
import {
  dropTarget,
  isNoopMove,
  keyboardMoveTarget,
  moveChannel,
  sidebarSections,
  useChannelGroupStore,
  useChannelStore,
  useToastStore,
} from '@meza/core';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { type SheetTarget, useNotifyUi } from '../notifications/state.ts';
import { shouldTakeFocus } from './keepFocus.ts';

/**
 * Moving channels in the sidebar: drag a channel row onto another row or a
 * category header (press and hold on touch), or press Alt+Up / Alt+Down on a
 * focused row. Channel rows stay draggable into panes as before; dropping on
 * the sidebar moves the channel instead.
 */

/** Data on the sidebar's channel-move drop targets. */
interface SlotData {
  type: 'channel-slot';
  /** '' for the ungrouped channels. */
  groupId: string;
  /** Absent on a header. */
  channelId?: string;
  /** Which header, as the ungrouped text and voice lists share groupId ''. */
  headerId?: string;
}

/** Where the drop line shows while dragging. */
export interface DropIndicator {
  groupId: string;
  channelId?: string;
  headerId?: string;
  edge: 'before' | 'after';
}

interface ChannelReorderValue {
  enabled: boolean;
  indicator: DropIndicator | null;
  /** The id of a hidden description of the keyboard shortcut. */
  hintId: string;
  /** The category last moved into, so a collapsed one opens; seq tells
   * repeated moves into the same one apart. */
  reveal: { groupId: string; seq: number } | null;
  moveByKeyboard: (channelId: string, direction: -1 | 1) => void;
  /** The row a keyboard move asked to keep focused, once rendered. */
  focusRequest: { channelId: string; seq: number; at: number } | null;
  /** True the first time it's called for a request: that row takes focus. */
  claimFocus: (seq: number) => boolean;
}

const ChannelReorderContext = createContext<ChannelReorderValue>({
  enabled: false,
  indicator: null,
  hintId: '',
  reveal: null,
  moveByKeyboard: () => {},
  focusRequest: null,
  claimFocus: () => false,
});

export function useChannelReorder(): ChannelReorderValue {
  return useContext(ChannelReorderContext);
}

const HINT_ID = 'sidebar-channel-move-hint';

function draggedChannelId(active: Active | null): string | null {
  const data = active?.data.current;
  if (data?.type !== 'sidebar') return null;
  const content = data.content as PaneContent | undefined;
  return content?.type === 'channel' || content?.type === 'voice'
    ? content.channelId
    : null;
}

function pointerY(event: DragMoveEvent | DragEndEvent): number | null {
  const start = event.activatorEvent;
  let y: number | undefined;
  if (typeof TouchEvent !== 'undefined' && start instanceof TouchEvent) {
    y = (start.touches[0] ?? start.changedTouches[0])?.clientY;
  } else if (start instanceof MouseEvent) {
    y = start.clientY;
  }
  return y === undefined ? null : y + event.delta.y;
}

function slotData(over: Over | null): SlotData | null {
  const data = over?.data.current;
  return data?.type === 'channel-slot' ? (data as SlotData) : null;
}

interface PlannedDrop {
  channelId: string;
  target: MoveTarget;
  indicator: DropIndicator;
  noop: boolean;
}

/** The ordered sections the sidebar shows to a channel of `type`. */
function sectionsFor(serverId: string, type: number) {
  const channels = useChannelStore.getState().byServer[serverId] ?? [];
  const groupIds = (
    useChannelGroupStore.getState().byServer[serverId] ?? []
  ).map((g) => g.id);
  return { channels, sections: sidebarSections(channels, groupIds, type) };
}

export function ChannelReorderProvider({
  serverId,
  enabled,
  children,
}: {
  serverId: string | null;
  enabled: boolean;
  children: ReactNode;
}) {
  const [indicator, setIndicator] = useState<DropIndicator | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [reveal, setReveal] = useState<{
    groupId: string;
    seq: number;
  } | null>(null);
  const indicatorKey = useRef('');
  const [focusRequest, setFocusRequest] = useState<{
    channelId: string;
    seq: number;
    at: number;
  } | null>(null);
  const claimedFocus = useRef(0);
  const claimFocus = useCallback((seq: number) => {
    if (seq <= claimedFocus.current) return false;
    claimedFocus.current = seq;
    return true;
  }, []);

  const showIndicator = useCallback((next: DropIndicator | null) => {
    const key = next
      ? `${next.groupId}|${next.channelId}|${next.headerId}|${next.edge}`
      : '';
    if (key === indicatorKey.current) return;
    indicatorKey.current = key;
    setIndicator(next);
  }, []);

  const plan = useCallback(
    (event: DragMoveEvent | DragEndEvent): PlannedDrop | null => {
      if (!enabled || !serverId) return null;
      const channelId = draggedChannelId(event.active);
      const slot = slotData(event.over);
      if (!channelId || !slot || !event.over) return null;
      const moving = useChannelStore
        .getState()
        .byServer[serverId]?.find((c) => c.id === channelId);
      if (!moving) return null;
      const { channels, sections } = sectionsFor(serverId, moving.type);
      const y = pointerY(event);
      const rect = event.over.rect;
      const after =
        !!slot.channelId && y !== null && y > rect.top + rect.height / 2;
      const target = dropTarget(
        sections,
        channelId,
        { groupId: slot.groupId, channelId: slot.channelId },
        after,
      );
      return {
        channelId,
        target,
        indicator: {
          groupId: slot.groupId,
          channelId: slot.channelId,
          headerId: slot.headerId,
          edge: after ? 'after' : 'before',
        },
        noop: isNoopMove(channels, channelId, target),
      };
    },
    [enabled, serverId],
  );

  const announceMove = useCallback(
    (channelId: string) => {
      if (!serverId) return;
      const channels = useChannelStore.getState().byServer[serverId] ?? [];
      const ch = channels.find((c) => c.id === channelId);
      if (!ch) return;
      const groupId = ch.channelGroupId ?? '';
      const { sections } = sectionsFor(serverId, ch.type);
      const list =
        sections.find((s) => s.groupId === groupId)?.channelIds ?? [];
      const groupName = groupId
        ? (useChannelGroupStore
            .getState()
            .byServer[serverId]?.find((g) => g.id === groupId)?.name ??
          'a category')
        : 'no category';
      setAnnouncement(
        `Moved ${ch.name} to ${groupName}, ${list.indexOf(channelId) + 1} of ${list.length}.`,
      );
    },
    [serverId],
  );

  const commit = useCallback(
    (channelId: string, target: MoveTarget) => {
      if (!serverId) return;
      // '' is the ungrouped Text / Voice lists, which collapse too.
      setReveal((r) => ({
        groupId: target.groupId,
        seq: (r?.seq ?? 0) + 1,
      }));
      const done = moveChannel(serverId, channelId, target);
      // The store has the new order already; announce it now.
      announceMove(channelId);
      done.catch((err: unknown) => {
        const message =
          err instanceof Error ? err.message : 'Could not move the channel.';
        setAnnouncement(message);
        useToastStore.getState().addToast(message, 'error');
      });
    },
    [serverId, announceMove],
  );

  useDndMonitor({
    onDragMove(event) {
      const p = plan(event);
      showIndicator(p && !p.noop ? p.indicator : null);
    },
    onDragEnd(event) {
      const p = plan(event);
      showIndicator(null);
      if (p && !p.noop) commit(p.channelId, p.target);
    },
    onDragCancel() {
      showIndicator(null);
    },
  });

  const moveByKeyboard = useCallback(
    (channelId: string, direction: -1 | 1) => {
      if (!enabled || !serverId) return;
      const moving = useChannelStore
        .getState()
        .byServer[serverId]?.find((c) => c.id === channelId);
      if (!moving) return;
      const { sections } = sectionsFor(serverId, moving.type);
      const target = keyboardMoveTarget(sections, channelId, direction);
      if (!target) {
        setAnnouncement(
          direction < 0
            ? `${moving.name} is already at the top.`
            : `${moving.name} is already at the bottom.`,
        );
        return;
      }
      // A move takes the row out of the DOM (and remounts it across
      // categories), which drops focus; the row takes it back once React
      // has committed it (useKeepFocusAfterMove).
      commit(channelId, target);
      setFocusRequest((r) => ({
        channelId,
        seq: (r?.seq ?? 0) + 1,
        at: performance.now(),
      }));
    },
    [enabled, serverId, commit],
  );

  const value = useMemo(
    () => ({
      enabled,
      indicator,
      hintId: HINT_ID,
      reveal,
      moveByKeyboard,
      focusRequest,
      claimFocus,
    }),
    [enabled, indicator, reveal, moveByKeyboard, focusRequest, claimFocus],
  );

  return (
    <ChannelReorderContext.Provider value={value}>
      {children}
      {enabled && (
        <span id={HINT_ID} hidden>
          Alt plus Up or Down arrow moves this channel; at the edge of a
          category it moves into the next one.
        </span>
      )}
      <output className="sr-only" aria-live="polite">
        {announcement}
      </output>
    </ChannelReorderContext.Provider>
  );
}

/**
 * Focuses a channel row after a keyboard move, from a layout effect so it
 * runs once the moved or remounted row is in the DOM.
 */
export function useKeepFocusAfterMove(
  channelId: string,
  row: React.RefObject<HTMLElement | null>,
) {
  const { focusRequest, claimFocus } = useChannelReorder();
  useLayoutEffect(() => {
    if (!focusRequest || !row.current) return;
    const requested = focusRequest.channelId === channelId;
    const active = document.activeElement;
    if (
      shouldTakeFocus({
        requested,
        firstClaim: requested && claimFocus(focusRequest.seq),
        focusLost: !active || active === document.body,
        ageMs: performance.now() - focusRequest.at,
      })
    ) {
      row.current.focus();
    }
  }, [focusRequest, channelId, row, claimFocus]);
}

/** Makes a channel row a drop target; returns where its drop line shows. */
export function useChannelDropSlot(channelId: string, groupId: string) {
  const { enabled, indicator } = useChannelReorder();
  const { setNodeRef } = useDroppable({
    id: `channel-slot-${channelId}`,
    data: { type: 'channel-slot', groupId, channelId } satisfies SlotData,
    disabled: !enabled,
  });
  const edge =
    indicator?.channelId === channelId && indicator.groupId === groupId
      ? indicator.edge
      : null;
  return { setNodeRef, edge };
}

/** Makes a category header (or the ungrouped lists' headers) a drop target. */
export function useCategoryDropSlot(groupId: string, slotId = groupId) {
  const { enabled, indicator } = useChannelReorder();
  const { setNodeRef } = useDroppable({
    id: `channel-slot-header-${slotId || 'ungrouped'}`,
    data: {
      type: 'channel-slot',
      groupId,
      headerId: slotId,
    } satisfies SlotData,
    disabled: !enabled,
  });
  const isTarget = !!indicator && indicator.headerId === slotId;
  return { setNodeRef, isTarget };
}

/** The line showing where a dragged channel will land. */
export function ChannelDropLine({ edge }: { edge: 'before' | 'after' | null }) {
  if (!edge) return null;
  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none absolute left-1 right-1 z-10 h-0.5 rounded-full bg-accent ${
        edge === 'before' ? '-top-px' : '-bottom-px'
      }`}
    />
  );
}

/**
 * The mobile layout has no panes to drop into, so its sidebar gets a
 * DndContext of its own, only for moving channels. On touch a drag starts
 * after pressing and holding a row, so the list still scrolls.
 */
const HoldOpensSheet = createContext(false);

/**
 * True inside MobileChannelDnd, where holding a row still opens its sheet
 * and the row's right-click menu stays closed.
 */
export function useHoldOpensSheet(): boolean {
  return useContext(HoldOpensSheet);
}

/** A hold that ends within this many pixels of where it started. */
const HOLD_STILL_PX = 8;

export function MobileChannelDnd({ children }: { children: ReactNode }) {
  const sensors = useSensors(
    useSensor(TouchSensor, {
      activationConstraint: { delay: 250, tolerance: 8 },
    }),
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
  );
  const [label, setLabel] = useState<string | null>(null);
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={pointerWithin}
      onDragStart={(e) => {
        const l = e.active.data.current?.label;
        setLabel(
          draggedChannelId(e.active) && typeof l === 'string' ? l : null,
        );
        navigator.vibrate?.(10);
      }}
      onDragEnd={(e) => {
        setLabel(null);
        // Holding still activates the drag too; letting go without moving
        // opens the row's notification sheet instead of a move.
        const sheet = e.active.data.current?.sheet as SheetTarget | undefined;
        if (sheet && Math.hypot(e.delta.x, e.delta.y) < HOLD_STILL_PX) {
          useNotifyUi.getState().openSheet(sheet);
        }
      }}
      onDragCancel={() => setLabel(null)}
    >
      <HoldOpensSheet.Provider value={true}>{children}</HoldOpensSheet.Provider>
      <DragOverlay dropAnimation={null}>
        {label ? (
          <div className="flex items-center gap-2 rounded-lg border border-border bg-bg-surface px-3 py-1.5 text-sm font-medium text-text shadow-lg">
            <span className="max-w-48 truncate">{label}</span>
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}
