import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import { reorderFighterEquipment } from '@/app/actions/reorder-fighter-equipment';
import { Equipment } from '@/types/equipment';

/** Saves a new order for a fighter's or its vehicle's equipment, shown right away. */
export function useReorderEquipment<T extends Equipment>({ fighterId, gangId, equipment, onEquipmentReorder }: {
  fighterId: string;
  gangId: string;
  equipment: T[];
  onEquipmentReorder: (reorder: (equipment: T[]) => T[]) => void;
}) {
  const reorderMutation = useMutation({
    mutationFn: async ({ ids }: { ids: string[]; previousEquipment: T[] }) => {
      const result = await reorderFighterEquipment({ fighter_id: fighterId, gang_id: gangId, equipment_ids: ids });
      if (!result.success) throw new Error(result.error || 'Failed to save the equipment order');
    },
    onError: (error, { ids, previousEquipment }) => {
      const previousOrder = new Map(previousEquipment.map(item => [item.fighter_equipment_id, item.sort_order]));
      onEquipmentReorder(current => {
        const reordered = current.filter(item => ids.includes(item.fighter_equipment_id));
        // Dragged again since: that order has its own save
        if (reordered.some(item => item.sort_order !== ids.indexOf(item.fighter_equipment_id))) return current;
        return current.map(item => reordered.includes(item)
          ? { ...item, sort_order: previousOrder.get(item.fighter_equipment_id) }
          : item);
      });
      toast.error(error.message);
    }
  });

  const handleReorder = (ids: string[]) => {
    onEquipmentReorder(current => current.map(item => {
      const index = ids.indexOf(item.fighter_equipment_id);
      return index === -1 ? item : { ...item, sort_order: index };
    }));
    // dnd-kit runs drag handlers inside a React transition that its drop animation waits for.
    // Saving after it returns keeps the row from freezing until the server answers.
    queueMicrotask(() => reorderMutation.mutate({ ids, previousEquipment: equipment }));
  };

  // An item being bought has a temp- id until the server answers, which can't be saved in an order
  const hasUnsavedItem = equipment.some(item => item.fighter_equipment_id.startsWith('temp-'));

  return { handleReorder, hasUnsavedItem };
}
