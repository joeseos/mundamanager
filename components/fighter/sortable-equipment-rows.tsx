'use client';

import React, { useRef, useState } from 'react';
import { DragDropProvider, type DragEndEvent, type DragOverEvent } from '@dnd-kit/react';
import { useSortable } from '@dnd-kit/react/sortable';
import { arrayMove } from '@dnd-kit/helpers';
import { directionBiased } from '@dnd-kit/collision';
import { Equipment } from '@/types/equipment';
import { rankListModifiers } from '@/components/ui/sortable-rank-list';
import { dndSensors, dragSurfaceProps } from '@/hooks/use-dnd-sensors';

type DragProps = React.ComponentPropsWithRef<'tr'>;

// One item with its effect and attachment rows, which move along with it. Only the item's own
// row starts a drag, by getting the drag props.
function SortableEquipment({ id, index, children }: {
  id: string;
  index: number;
  children: (dragProps: DragProps) => React.ReactNode;
}) {
  const { ref, handleRef } = useSortable({ id, index, collisionDetector: directionBiased });
  const surface = dragSurfaceProps(true);

  return (
    <tbody
      ref={ref}
      // Lifted out of the table while dragged, so it lays out its own columns. Styled by dnd-kit's
      // attribute because a class would be copied to the placeholder left in the table.
      className="data-dnd-dragging:table data-dnd-dragging:bg-card data-dnd-dragging:shadow-md"
    >
      {children({
        ...surface,
        ref: handleRef,
        // dnd-kit would make it a button, which hides the cells from screen readers
        role: 'row',
        style: { ...surface.style, cursor: 'grab' },
      })}
    </tbody>
  );
}

/**
 * Drag-to-reorder equipment inside a `<table>`, with one `<tbody>` per item. The table's
 * column widths must be on the cells too, for the item being dragged.
 */
export function SortableEquipmentRows<T extends Pick<Equipment, 'fighter_equipment_id'>>({ items, canReorder, onReorder, children }: {
  items: T[];
  canReorder: boolean;
  onReorder: (ids: string[]) => void;
  /** The drag props go on the row that starts a drag */
  children: (item: T, index: number, dragProps?: DragProps) => React.ReactNode;
}) {
  // The live order during a drag. Also in a ref so handleDragEnd reads the last move even if
  // its render hasn't committed yet.
  const [dragIds, setDragIds] = useState<string[] | null>(null);
  const dragIdsRef = useRef<string[] | null>(null);
  const itemIds = items.map(item => item.fighter_equipment_id);
  const orderedItems = dragIds
    ? [...items].sort((a, b) => dragIds.indexOf(a.fighter_equipment_id) - dragIds.indexOf(b.fighter_equipment_id))
    : items;

  // As in DraggableFighters: the library's own sorting flips the order back and forth when
  // items differ in height (dnd-kit#1950), so the dragged item takes the target's slot here.
  const handleDragOver = (event: DragOverEvent) => {
    event.preventDefault();
    const { source, target } = event.operation;
    if (!source || !target || source.id === target.id) return;

    const ids = dragIdsRef.current ?? itemIds;
    dragIdsRef.current = arrayMove(ids, ids.indexOf(String(source.id)), ids.indexOf(String(target.id)));
    setDragIds(dragIdsRef.current);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const ids = dragIdsRef.current;
    dragIdsRef.current = null;
    setDragIds(null);
    if (!event.canceled && ids?.some((id, index) => id !== itemIds[index])) onReorder(ids);
  };

  if (!canReorder || items.length < 2) {
    return items.map((item, index) => <tbody key={item.fighter_equipment_id}>{children(item, index)}</tbody>);
  }

  return (
    <DragDropProvider
      sensors={dndSensors}
      modifiers={rankListModifiers}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
    >
      {orderedItems.map((item, index) => (
        <SortableEquipment
          key={item.fighter_equipment_id}
          id={item.fighter_equipment_id}
          index={index}
        >
          {(dragProps) => children(item, index, dragProps)}
        </SortableEquipment>
      ))}
    </DragDropProvider>
  );
}
