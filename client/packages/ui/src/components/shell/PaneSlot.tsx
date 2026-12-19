import { useDroppable } from '@dnd-kit/core';
import type { DropPosition } from '@meza/core';
import type { ReactNode } from 'react';

interface PaneSlotProps {
  paneId: string;
  isDragging: boolean;
  children: ReactNode;
}

export function PaneSlot({ paneId, isDragging, children }: PaneSlotProps) {
  const { setNodeRef } = useDroppable({
    id: `drop-${paneId}`,
    data: { paneId },
    disabled: isDragging,
  });

  return (
    <div
      ref={setNodeRef}
      data-pane-id={paneId}
      className="flex flex-1 min-h-0 min-w-0"
    >
      {children}
    </div>
  );
}

// Inset 6px from the pane's edge, so the target reads as a card of its own.
const edgeStyles: Record<Exclude<DropPosition, 'center'>, string> = {
  left: 'inset-y-1.5 left-1.5 w-[calc(50%-9px)]',
  right: 'inset-y-1.5 right-1.5 w-[calc(50%-9px)]',
  top: 'inset-x-1.5 top-1.5 h-[calc(50%-9px)]',
  bottom: 'inset-x-1.5 bottom-1.5 h-[calc(50%-9px)]',
};
const zoneStyle =
  'pointer-events-none absolute z-10 rounded-[calc(var(--radius-pane)-4px)] border border-accent bg-accent-subtle';

export function DropZoneOverlay({ zone }: { zone: DropPosition }) {
  if (zone === 'center') {
    return <div className={`${zoneStyle} inset-1.5`} />;
  }

  return <div className={`${zoneStyle} ${edgeStyles[zone]}`} />;
}
