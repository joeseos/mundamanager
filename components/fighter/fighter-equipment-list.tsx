'use client';

import dynamic from 'next/dynamic';
import React, { useState, useEffect } from 'react';
import { toast } from 'sonner';
import { useMutation } from '@tanstack/react-query';
import { DragDropProvider, type DragEndEvent, type DragOverEvent } from '@dnd-kit/react';
import { useSortable } from '@dnd-kit/react/sortable';
import { arrayMove } from '@dnd-kit/helpers';
import { directionBiased } from '@dnd-kit/collision';
import Modal from '@/components/ui/modal';
import { Equipment } from '@/types/equipment';
import { UserPermissions } from '@/types/user-permissions';
import { sellEquipmentFromFighter } from '@/app/actions/sell-equipment';
import { moveEquipmentToStash } from '@/app/actions/move-to-stash';
import { deleteEquipmentFromFighter, buyEquipmentForFighter, deleteEquipmentEffect } from '@/app/actions/equipment';
import { parseTradePointsCost } from '@/utils/campaigns/resources';
import { Button } from "@/components/ui/button";
import { MdCurrencyExchange } from 'react-icons/md';
import { FaBox } from 'react-icons/fa';
import { LuGripVertical, LuTrash2, LuSquarePen } from 'react-icons/lu';
import { MdOutlineRemoveCircleOutline  } from 'react-icons/md';
import { TbCornerLeftUp } from 'react-icons/tb';
import { SellConfirmModal } from '@/components/equipment/sell-confirm-modal';
import FighterEffectSelection from '@/components/fighter-effect-selection';
import { FighterEffectType, FighterEffect } from '@/types/fighter-effect';
import { applySelfUpgradesToEquipment } from '@/app/actions/equipment';
import { applyWeaponModifiers } from '@/utils/effect-modifiers';
import { FighterLoadout } from '@/types/equipment';
import { Badge } from '@/components/ui/badge';
import { setActiveLoadout } from '@/app/actions/loadouts';
import { reorderFighterEquipment } from '@/app/actions/reorder-fighter-equipment';
import { byEquipmentOrder } from '@/utils/equipment-order';
import { rankListModifiers } from '@/components/ui/sortable-rank-list';
import { dndSensorsDistance } from '@/hooks/use-dnd-sensors';
import { EquipmentTooltipTrigger } from '@/components/equipment/equipment-tooltip';
import { Tooltip } from '@/components/ui/tooltip';
import { getTooltipAttribute } from '@/components/ui/tooltip-renderers';

const FighterLoadoutsModal = dynamic(() => import('@/components/fighter/fighter-loadouts-modal'), { ssr: false });

// No active loadout, or one we can't resolve, means nothing is out of it.
export function isEquipmentInActiveLoadout(
  fighterEquipmentId: string,
  loadouts: FighterLoadout[],
  activeLoadoutId: string | null | undefined
): boolean {
  if (!activeLoadoutId) return true;
  const activeLoadout = loadouts.find(l => l.id === activeLoadoutId);
  if (!activeLoadout) return true;
  return activeLoadout.equipment_ids.includes(fighterEquipmentId);
}

function renderExoticBeastCostTooltip({ content, activeAnchor }: { content: React.ReactNode; activeAnchor: Element | null }) {
  const base = getTooltipAttribute(activeAnchor, 'data-tooltip-cost-base');
  const advancements = getTooltipAttribute(activeAnchor, 'data-tooltip-cost-advancements');
  const equipment = getTooltipAttribute(activeAnchor, 'data-tooltip-cost-equipment');
  const total = getTooltipAttribute(activeAnchor, 'data-tooltip-cost-total');

  if (!base || !total) {
    return content;
  }

  const rows: Array<{ label: string; value: string }> = [
    { label: 'Base cost', value: base },
  ];
  if (Number(advancements) > 0) {
    rows.push({ label: 'Advancements', value: `+${advancements}` });
  }
  if (Number(equipment) > 0) {
    rows.push({ label: 'Equipment', value: `+${equipment}` });
  }

  return (
    <div>
      <div className="mb-1.5 text-sm font-semibold">Cost Breakdown</div>
      {rows.map(({ label, value }) => (
        <div key={label} className="flex justify-between gap-3">
          <span>{label}</span>
          <span>{value}</span>
        </div>
      ))}
      <div className="mt-1 flex justify-between gap-3 border-t border-neutral-700 pt-1">
        <span>Total:</span>
        <span>{total}</span>
      </div>
    </div>
  );
}

// One item with its effect and attachment rows, which move along with it
function SortableEquipment({ id, index, name, canReorder, disabled, children }: {
  id: string;
  index: number;
  name: string;
  /** Shows the drag handle */
  canReorder: boolean;
  /** Holds dragging for now, with the handle still shown */
  disabled: boolean;
  children: (dragHandle: React.ReactNode) => React.ReactNode;
}) {
  const { ref, handleRef } = useSortable({
    id,
    index,
    disabled: !canReorder || disabled,
    collisionDetector: directionBiased,
  });

  return (
    <tbody
      ref={ref}
      // Lifted out of the table while dragged, so it lays out its own columns. Styled by dnd-kit's
      // attribute because a class would be copied to the placeholder left in the table.
      className="data-dnd-dragging:table data-dnd-dragging:bg-card data-dnd-dragging:shadow-md data-dnd-dragging:[&>tr>td:first-child]:w-[75%]"
    >
      {children(canReorder && (
        <span
          ref={handleRef}
          className="-m-2 shrink-0 cursor-grab touch-none p-2 text-muted-foreground"
          aria-label={`Drag to reorder ${name}`}
        >
          <LuGripVertical className="h-4 w-4" />
        </span>
      ))}
    </tbody>
  );
}

// One type of equipment, which its items are reordered within
function SortableEquipmentGroup({ items, onReorder, renderItem }: {
  items: Equipment[];
  onReorder: (ids: string[]) => void;
  renderItem: (item: Equipment, index: number) => React.ReactNode;
}) {
  // The live order during a drag. Also in a ref so handleDragEnd reads the last move even if
  // its render hasn't committed yet.
  const [dragIds, setDragIds] = useState<string[] | null>(null);
  const dragIdsRef = React.useRef<string[] | null>(null);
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

  return (
    <DragDropProvider
      sensors={dndSensorsDistance}
      modifiers={rankListModifiers}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
    >
      {orderedItems.map(renderItem)}
    </DragDropProvider>
  );
}

interface WeaponListProps {
  fighterId: string;
  gangId: string;
  gangCredits: number;
  fighterCredits: number;
  onEquipmentUpdate: (updatedEquipment: Equipment[], newFighterCredits: number, newGangCredits: number, deletedEffects?: string[]) => void;
  equipment?: Equipment[];
  onAddEquipment: () => void;
  userPermissions: UserPermissions;
  onRegisterPurchase?: (fn: (payload: { params: any; item: Equipment }) => void) => void;
  onGangTradePointsUpdate?: (newTradePoints: number) => void;
  fighterEffects?: Record<string, FighterEffect[]>;
  onEffectsUpdate?: (updatedEffects: Record<string, FighterEffect[]>) => void;
  loadouts?: FighterLoadout[];
  activeLoadoutId?: string | null;
  onLoadoutsUpdate?: (loadouts: FighterLoadout[], activeLoadoutId: string | null) => void;
  editionSlug?: string | null;
}


export function WeaponList({
  fighterId,
  gangId,
  gangCredits,
  fighterCredits,
  onEquipmentUpdate,
  equipment = [],
  onAddEquipment,
  userPermissions,
  onRegisterPurchase,
  onGangTradePointsUpdate,
  fighterEffects = {},
  onEffectsUpdate,
  loadouts = [],
  activeLoadoutId,
  onLoadoutsUpdate,
  editionSlug
}: WeaponListProps) {
  const [showLoadoutsModal, setShowLoadoutsModal] = useState(false);
  
  const [deleteModalData, setDeleteModalData] = useState<{ id: string; equipmentId: string; name: string } | null>(null);
  const [sellModalData, setSellModalData] = useState<Equipment | null>(null);
  const [stashModalData, setStashModalData] = useState<Equipment | null>(null);
  const [upgradeModalData, setUpgradeModalData] = useState<Equipment | null>(null);
  const [upgradeEffectTypes, setUpgradeEffectTypes] = useState<FighterEffectType[]>([]);
  const [loadingEffects, setLoadingEffects] = useState(false);
  const [isUpgradeValid, setIsUpgradeValid] = useState(false);
  const [deleteEffectModalData, setDeleteEffectModalData] = useState<{ effectId: string; fighterEquipmentId: string; effectName: string; creditsIncrease: number } | null>(null);
  const effectSelectionRef = React.useRef<{ handleConfirm: () => Promise<boolean>; isValid: () => boolean; getSelectedEffects: () => string[] }>(null);

  // Register purchase handler for parent (so ItemModal can delegate and close immediately)
  useEffect(() => {
    if (onRegisterPurchase) {
      onRegisterPurchase(async ({ params, item }: { params: any; item: Equipment }) => {
        const previousEquipment = [...equipment];
        const previousFighterCredits = fighterCredits;
        const previousGangCredits = gangCredits;

        const isWeapon = item.equipment_type === 'weapon';
        const isMaster = Boolean(params.master_crafted && isWeapon);
        const useBaseForRating = Boolean(params.use_base_cost_for_rating);
        const baseForRating = item.adjusted_cost ?? item.cost ?? 0;
        const appliedRatingCost = useBaseForRating ? baseForRating : (params.manual_cost || baseForRating);
        const ratingCostGuess = isMaster
          ? Math.ceil((appliedRatingCost * 1.25) / 5) * 5
          : appliedRatingCost;

        const tempId = `temp-${Date.now()}`;
        const optimisticEquipment: Equipment = {
          ...item,
          fighter_equipment_id: tempId,
          cost: ratingCostGuess,
          is_master_crafted: isMaster ? true : item.is_master_crafted,
          target_equipment_id: params?.equipment_target?.target_equipment_id || params?.target_equipment_id || item.target_equipment_id,
        } as Equipment;

        try {
          onEquipmentUpdate(
            [...previousEquipment, optimisticEquipment],
            previousFighterCredits + ratingCostGuess,
            previousGangCredits - (params.manual_cost || 0)
          );

          const result = await buyEquipmentForFighter(params);
          if (!result.success) {
            throw new Error(result.error || 'Failed to buy equipment');
          }

          const data = result.data;
          const newGangCredits = data?.updategangsCollection?.records?.[0]?.credits ?? previousGangCredits;
          const serverRatingCost = data?.rating_cost ?? ratingCostGuess;
          const serverPurchaseCost = data?.purchase_cost ?? params.manual_cost ?? serverRatingCost;
          const newEquipmentId = data?.insertIntofighter_equipmentCollection?.records?.[0]?.id;

          const updated = [...previousEquipment, {
            ...item,
            fighter_equipment_id: newEquipmentId || tempId,
            cost: serverRatingCost,
            is_master_crafted: Boolean(data?.insertIntofighter_equipmentCollection?.records?.[0]?.is_master_crafted) || isMaster,
            target_equipment_id: params?.equipment_target?.target_equipment_id || params?.target_equipment_id || item.target_equipment_id,
          } as Equipment];

          onEquipmentUpdate(updated, previousFighterCredits + serverRatingCost, newGangCredits);

          const newGangTradePoints = data?.updategangsCollection?.records?.[0]?.trade_points;
          if (onGangTradePointsUpdate && newGangTradePoints !== undefined) {
            onGangTradePointsUpdate(newGangTradePoints);
          }

          const baseCostText = item.cost_resource_name
            ? `${item.cost_resource_amount} ${item.cost_resource_name}`
            : `${serverPurchaseCost} credits`;
          const tradePointsCost = parseTradePointsCost(params.manual_trade_points);
          const costText = tradePointsCost > 0
            ? `${baseCostText} and ${tradePointsCost} TP`
            : baseCostText;
          toast.success('Equipment purchased', { description: `Successfully bought ${item.equipment_name} for ${costText}` });
        } catch (err) {
          onEquipmentUpdate(previousEquipment, previousFighterCredits, previousGangCredits);
          toast.error(err instanceof Error ? err.message : 'Failed to buy equipment');
        }
      });
    }
  }, [onRegisterPurchase, equipment, fighterCredits, gangCredits, onEquipmentUpdate, onGangTradePointsUpdate]);

  // An item and the equipment it granted (e.g. an Outrider Quad's weapon), which go together when it is sold, deleted or stashed
  const withGranted = (item: Equipment) =>
    [item, ...equipment.filter(e => e.granted_by_equipment_id === item.fighter_equipment_id)];
  const costOf = (items: Equipment[]) => items.reduce((sum, e) => sum + (e.cost ?? 0), 0);

  const handleDeleteEquipment = async (fighterEquipmentId: string, equipmentId: string) => {
    // Snapshot for rollback
    const previousEquipment = [...equipment];
    const previousFighterCredits = fighterCredits;
    const previousGangCredits = gangCredits;

    try {
      // Find the equipment before deleting
      const equipmentToDelete = equipment.find(e => e.fighter_equipment_id === fighterEquipmentId);
      if (!equipmentToDelete) {
        throw new Error('Equipment not found');
      }

      // Optimistic UI: remove item and adjust fighter credits
      const removed = withGranted(equipmentToDelete);
      const optimisticEquipment = equipment.filter(e => !removed.includes(e));
      const optimisticFighterCredits = previousFighterCredits - costOf(removed);
      onEquipmentUpdate(optimisticEquipment, optimisticFighterCredits, previousGangCredits);

      // Execute server action
      const result = await deleteEquipmentFromFighter({
        fighter_equipment_id: fighterEquipmentId,
        gang_id: gangId,
        fighter_id: fighterId
      });

      if (!result.success) {
        throw new Error(result.error || 'Failed to delete equipment');
      }

      // Reconcile with server-provided fighter total cost if available
      const serverFighterTotal = result.data?.updatedFighterTotalCost as number | null | undefined;
      const finalFighterCredits = typeof serverFighterTotal === 'number' 
        ? serverFighterTotal 
        : optimisticFighterCredits;

      onEquipmentUpdate(optimisticEquipment, finalFighterCredits, previousGangCredits);

      toast.success(`Successfully deleted ${equipmentToDelete.equipment_name}`);
      setDeleteModalData(null);
    } catch (error) {
      // Rollback
      onEquipmentUpdate(previousEquipment, previousFighterCredits, previousGangCredits);
      console.error('Error deleting equipment:', error);
      toast.error('Failed to delete equipment. Please try again.');
    }
  };

  const handleSellEquipment = async (fighterEquipmentId: string, equipmentId: string, manualCost: number) => {
    // Snapshot for rollback
    const previousEquipment = [...equipment];
    const previousFighterCredits = fighterCredits;
    const previousGangCredits = gangCredits;

    try {
      const equipmentToSell = equipment.find(
        item => item.fighter_equipment_id === fighterEquipmentId
      );
      if (!equipmentToSell) throw new Error('Equipment not found');

      // Optimistic UI: remove item, adjust fighter and gang credits
      const removed = withGranted(equipmentToSell);
      const optimisticEquipment = equipment.filter(item => !removed.includes(item));
      const optimisticFighterCredits = previousFighterCredits - costOf(removed);
      const optimisticGangCredits = previousGangCredits + (manualCost || 0);
      onEquipmentUpdate(optimisticEquipment, optimisticFighterCredits, optimisticGangCredits);

      // Server action
      const result = await sellEquipmentFromFighter({
        fighter_equipment_id: fighterEquipmentId,
        manual_cost: manualCost
      });

      if (!result.success) {
        throw new Error(result.error || 'Failed to sell equipment');
      }

      const reconciledGangCredits = result.data?.gang?.credits ?? optimisticGangCredits;
      onEquipmentUpdate(optimisticEquipment, optimisticFighterCredits, reconciledGangCredits);

      const sellDesc = equipmentToSell.cost_resource_name
        ? `Returned ${manualCost} ${equipmentToSell.cost_resource_name}`
        : `Sold ${equipmentToSell.equipment_name} for ${manualCost || 0} credits`;
      toast.success("Success", { description: sellDesc });
    } catch (error) {
      // Rollback
      onEquipmentUpdate(previousEquipment, previousFighterCredits, previousGangCredits);
      console.error('Error selling equipment:', error);
      toast.error("Error", { description: error instanceof Error ? error.message : "Failed to sell equipment" });
    } finally {
      setSellModalData(null);
    }
  };

  const handleStashEquipment = async (fighterEquipmentId: string, equipmentId: string) => {
    // Snapshot for rollback
    const previousEquipment = [...equipment];
    const previousFighterCredits = fighterCredits;
    const previousGangCredits = gangCredits;

    try {
      // Find the equipment before moving to stash
      const equipmentToStash = equipment.find(e => e.fighter_equipment_id === fighterEquipmentId);
      if (!equipmentToStash) {
        throw new Error('Equipment not found');
      }

      // Optimistic UI: remove item and adjust fighter credits (gang credits unchanged)
      const removed = withGranted(equipmentToStash);
      const optimisticEquipment = equipment.filter(item => !removed.includes(item));
      const optimisticFighterCredits = previousFighterCredits - costOf(removed);
      onEquipmentUpdate(optimisticEquipment, optimisticFighterCredits, previousGangCredits);

      // Server action
      const result = await moveEquipmentToStash({
        fighter_equipment_id: fighterEquipmentId
      });

      if (!result.success) {
        throw new Error(result.error || 'Failed to move equipment to stash');
      }

      toast.success("Success", { description: `${equipmentToStash.equipment_name} moved to gang stash` });
    } catch (error) {
      // Rollback on error
      onEquipmentUpdate(previousEquipment, previousFighterCredits, previousGangCredits);
      console.error('Error moving equipment to stash:', error);
      toast.error("Error", { description: error instanceof Error ? error.message : "Failed to move equipment to stash" });
    } finally {
      setStashModalData(null);
    }
  };

  // Granted equipment (e.g. an Outrider Quad's weapon) nests under the item that granted it, when listed
  const equipmentById = new Map(equipment.map(item => [item.fighter_equipment_id, item]));
  const grantedByOf = (item: Equipment) =>
    item.granted_by_equipment_id ? equipmentById.get(item.granted_by_equipment_id) : undefined;

  // Separate equipment into parent items and child items (equipment targeting or granted by other equipment)
  const parentIdOf = (item: Equipment) => item.target_equipment_id || grantedByOf(item)?.fighter_equipment_id;
  const parentEquipment = equipment.filter(item => !parentIdOf(item));
  const childEquipment = equipment.filter(item => parentIdOf(item));

  const sortedParentEquipment = [...parentEquipment].sort(byEquipmentOrder(item => item.equipment_name));

  // Build a tree structure: map parent equipment IDs to their child equipment
  const equipmentTree = new Map<string, Equipment[]>();
  childEquipment.forEach(child => {
    const parentId = parentIdOf(child)!;
    if (!equipmentTree.has(parentId)) {
      equipmentTree.set(parentId, []);
    }
    equipmentTree.get(parentId)!.push(child);
  });

  // Sort children within each parent group
  equipmentTree.forEach((children) => {
    children.sort((a, b) => a.equipment_name.localeCompare(b.equipment_name));
  });

  // Listed by type, and reordered within it
  const equipmentGroups = (['weapon', 'vehicle_upgrade', 'wargear'] as const)
    .map(type => ({ type, items: sortedParentEquipment.filter(item => item.equipment_type === type) }))
    .filter(group => group.items.length > 0);

  const canReorder = userPermissions.canEdit && equipmentGroups.some(group => group.items.length > 1);
  // An item being bought has a temp- id until the server answers, which can't be saved in an order
  const hasUnsavedItem = equipment.some(item => item.fighter_equipment_id.startsWith('temp-'));

  const reorderMutation = useMutation({
    mutationFn: async ({ ids }: { ids: string[]; previousEquipment: Equipment[] }) => {
      const result = await reorderFighterEquipment({ fighter_id: fighterId, gang_id: gangId, equipment_ids: ids });
      if (!result.success) throw new Error(result.error || 'Failed to save the equipment order');
    },
    onError: (error, { previousEquipment }) => {
      // Only the order goes back: an item may have been bought or sold meanwhile
      const previousOrder = new Map(previousEquipment.map(item => [item.fighter_equipment_id, item.sort_order]));
      onEquipmentUpdate(
        equipment.map(item => ({ ...item, sort_order: previousOrder.get(item.fighter_equipment_id) })),
        fighterCredits,
        gangCredits
      );
      toast.error(error.message);
    }
  });

  const handleReorder = (ids: string[]) => {
    onEquipmentUpdate(
      equipment.map(item => {
        const index = ids.indexOf(item.fighter_equipment_id);
        return index === -1 ? item : { ...item, sort_order: index };
      }),
      fighterCredits,
      gangCredits
    );
    // dnd-kit runs drag handlers inside a React transition that its drop animation waits for.
    // Saving after it returns keeps the row from freezing until the server answers.
    queueMicrotask(() => reorderMutation.mutate({ ids, previousEquipment: equipment }));
  };

  // Handle opening upgrade modal and fetching effect types
  const handleOpenUpgradeModal = async (item: Equipment) => {
    setUpgradeModalData(item);
    setLoadingEffects(true);

    try {
      const response = await fetch(`/api/fighter-effects?equipmentId=${item.equipment_id}`);
      if (!response.ok) {
        throw new Error('Failed to fetch effects');
      }
      const effectTypes = await response.json();
      // Filter to only show editable effects (is_editable: true in type_specific_data)
      const editableEffects = effectTypes
        .filter((et: any) => et.type_specific_data?.is_editable === true)
        .sort((a: FighterEffectType, b: FighterEffectType) =>
          (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity)
        );
      setUpgradeEffectTypes(editableEffects);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to load effect options');
      setUpgradeModalData(null);
    } finally {
      setLoadingEffects(false);
    }
  };

  // TanStack Query mutation for applying effects with optimistic updates
  const applyEffectMutation = useMutation({
    mutationFn: async (variables: {
      selectedEffectIds: string[];
      equipmentData: Equipment;
      effectTypesData: FighterEffectType[];
    }) => {
      // Calculate total credits_increase from selected effects
      const selectedEffects = variables.effectTypesData.filter(et => variables.selectedEffectIds.includes(et.id));
      const totalCreditsIncrease = selectedEffects.reduce((sum, effect) => {
        const creditsIncrease = effect.type_specific_data?.credits_increase;
        return sum + (typeof creditsIncrease === 'number' ? creditsIncrease : 0);
      }, 0);

      // Apply all effects in a single batch call
      const result = await applySelfUpgradesToEquipment({
        fighter_equipment_id: variables.equipmentData.fighter_equipment_id,
        effect_type_ids: variables.selectedEffectIds,
        fighter_id: fighterId,
        gang_id: gangId,
        credits_increase: totalCreditsIncrease
      });

      if (!result.success) {
        throw new Error(result.error || 'Failed to apply effects');
      }

      return { success: true };
    },
    onMutate: async (variables) => {
      const { equipmentData, effectTypesData, selectedEffectIds } = variables;

      // Store previous state for rollback
      const previousEquipment = [...equipment];
      const previousFighterCredits = fighterCredits;
      const previousGangCredits = gangCredits;
      const previousFighterEffects = { ...fighterEffects };

      // Build optimistic effect data from selected effects
      const selectedEffects = effectTypesData.filter(et => selectedEffectIds.includes(et.id));

      // Build optimistic FighterEffect objects (include modifiers for weapon profile updates)
      const newEffects: FighterEffect[] = selectedEffects.map((effect, index) => {
        const tempId = `temp-${Date.now()}-${index}`;
        return {
          id: tempId,
          effect_name: effect.effect_name,
          fighter_equipment_id: equipmentData.fighter_equipment_id,
          fighter_effect_type_id: effect.id,
          fighter_effect_modifiers: (effect.modifiers || []).map((m, mi) => ({
            id: `temp-mod-${tempId}-${mi}`,
            fighter_effect_id: tempId,
            stat_name: m.stat_name,
            numeric_value: m.default_numeric_value ?? 0,
            operation: m.operation,
          })),
          type_specific_data: effect.type_specific_data ?? undefined,
          sort_order: effect.sort_order ?? null
        };
      });

      // Apply optimistic update: add effect_names and update weapon profiles
      const optimisticEquipment = equipment.map(item => {
        if (item.fighter_equipment_id === equipmentData.fighter_equipment_id) {
          const existingEffectNames = item.effect_names || [];
          const newEffectNames = selectedEffects.map(e => e.effect_name);

          let updatedProfiles = item.weapon_profiles;
          if (item.equipment_type === 'weapon' && updatedProfiles?.length) {
            updatedProfiles = applyWeaponModifiers(updatedProfiles, newEffects);
          }

          return {
            ...item,
            // Each name once, like gang assembly: an upgrade can be on the weapon more than once
            effect_names: [...new Set([...existingEffectNames, ...newEffectNames])],
            weapon_profiles: updatedProfiles,
          };
        }
        return item;
      });

      // Add new effects to 'equipment' category (or create it)
      const updatedFighterEffects = {
        ...fighterEffects,
        equipment: [...(fighterEffects.equipment || []), ...newEffects]
      };

      // Calculate total credits increase from selected effects
      const totalCreditsIncrease = selectedEffects.reduce((sum, effect) => {
        const creditsIncrease = effect.type_specific_data?.credits_increase;
        return sum + (typeof creditsIncrease === 'number' ? creditsIncrease : 0);
      }, 0);

      // Apply optimistic updates
      onEquipmentUpdate(optimisticEquipment, previousFighterCredits + totalCreditsIncrease, previousGangCredits);
      if (onEffectsUpdate) {
        onEffectsUpdate(updatedFighterEffects);
      }

      // Return context for rollback
      return {
        previousEquipment,
        previousFighterCredits,
        previousGangCredits,
        previousFighterEffects
      };
    },
    onSuccess: (_data, variables) => {
      const selectedEffects = variables.effectTypesData.filter(et => variables.selectedEffectIds.includes(et.id));
      const effectName = selectedEffects[0]?.effect_name || 'Effect';
      toast.success(`${effectName} added successfully`);
    },
    onError: (error, _variables, context) => {
      // Rollback to previous state on error
      if (context) {
        onEquipmentUpdate(
          context.previousEquipment,
          context.previousFighterCredits,
          context.previousGangCredits
        );
        if (onEffectsUpdate && context.previousFighterEffects) {
          onEffectsUpdate(context.previousFighterEffects);
        }
      }

      toast.error(error instanceof Error ? error.message : 'Failed to apply effects');
    }
  });

  // Handle confirm - close modal and fire mutation directly (like skills pattern)
  const handleConfirmEffects = () => {
    if (!effectSelectionRef.current?.isValid() || !upgradeModalData) {
      return false;
    }

    // Get selected effects directly from ref
    const selectedEffectIds = effectSelectionRef.current.getSelectedEffects();
    if (selectedEffectIds.length === 0) return false;

    // Store data for mutation before clearing state
    const equipmentData = upgradeModalData;
    const effectTypesData = upgradeEffectTypes;

    // Close modal immediately for instant UX feedback
    setUpgradeModalData(null);
    setUpgradeEffectTypes([]);
    setIsUpgradeValid(false);

    // Fire mutation directly (like skills does) - onMutate runs synchronously
    applyEffectMutation.mutate({
      selectedEffectIds,
      equipmentData,
      effectTypesData
    });

    return true;
  };

  // Mutation for deleting equipment effects with optimistic update
  const deleteEffectMutation = useMutation({
    mutationFn: async (params: { effectId: string; fighterEquipmentId: string; effectName: string; creditsIncrease: number }) => {
      const result = await deleteEquipmentEffect({
        effect_id: params.effectId,
        fighter_id: fighterId,
        gang_id: gangId,
        fighter_equipment_id: params.fighterEquipmentId,
        credits_increase: params.creditsIncrease
      });
      if (!result.success) {
        throw new Error(result.error || 'Failed to delete effect');
      }
      return result;
    },
    onMutate: async (params) => {
      // Snapshot previous state
      const previousEquipment = [...equipment];
      const previousFighterEffects = { ...fighterEffects };

      // Optimistically remove the effect from fighterEffects
      const updatedFighterEffects: Record<string, FighterEffect[]> = {};
      for (const [category, effects] of Object.entries(fighterEffects)) {
        updatedFighterEffects[category] = effects.filter(e => e.id !== params.effectId);
      }

      // Optimistically remove the effect_name from the equipment, unless another copy of the upgrade is still on it
      const nameStillOnItem = Object.values(updatedFighterEffects).flat().some(
        e => e.fighter_equipment_id === params.fighterEquipmentId && e.effect_name === params.effectName
      );
      const updatedEquipment = nameStillOnItem ? equipment : equipment.map(item => {
        if (item.fighter_equipment_id === params.fighterEquipmentId) {
          return {
            ...item,
            effect_names: (item.effect_names || []).filter(name => name !== params.effectName)
          };
        }
        return item;
      });

      onEquipmentUpdate(updatedEquipment, fighterCredits, gangCredits);
      if (onEffectsUpdate) {
        onEffectsUpdate(updatedFighterEffects);
      }

      return { previousEquipment, previousFighterEffects };
    },
    onError: (error, _variables, context) => {
      // Rollback on error
      if (context?.previousEquipment) {
        onEquipmentUpdate(context.previousEquipment, fighterCredits, gangCredits);
      }
      if (context?.previousFighterEffects && onEffectsUpdate) {
        onEffectsUpdate(context.previousFighterEffects);
      }
      toast.error(error instanceof Error ? error.message : 'Failed to delete effect');
    },
    onSuccess: (_data, params) => {
      toast.success(`${params.effectName} removed successfully`);
    }
  });

  const handleConfirmDeleteEffect = () => {
    if (!deleteEffectModalData) return;

    // Close modal immediately for instant UX
    setDeleteEffectModalData(null);

    // Fire mutation
    deleteEffectMutation.mutate({
      effectId: deleteEffectModalData.effectId,
      fighterEquipmentId: deleteEffectModalData.fighterEquipmentId,
      effectName: deleteEffectModalData.effectName,
      creditsIncrease: deleteEffectModalData.creditsIncrease
    });
  };

  // TanStack Query mutation for setting active loadout with optimistic update
  const setActiveLoadoutMutation = useMutation({
    mutationFn: async (loadoutId: string | null) => {
      const result = await setActiveLoadout({
        loadout_id: loadoutId,
        fighter_id: fighterId,
        gang_id: gangId
      });
      if (!result.success) throw new Error(result.error || 'Failed to set active loadout');
      return { loadoutId };
    },
    onMutate: async (loadoutId) => {
      const previousActiveLoadoutId = activeLoadoutId ?? null;
      onLoadoutsUpdate?.(loadouts, loadoutId);  // Optimistic update
      return { previousActiveLoadoutId };
    },
    onError: (error, _loadoutId, context) => {
      if (context) onLoadoutsUpdate?.(loadouts, context.previousActiveLoadoutId);  // Rollback
      toast.error(error instanceof Error ? error.message : 'Failed to set active loadout');
    },
    onSuccess: (_data, loadoutId) => {
      const loadoutName = loadoutId
        ? loadouts.find(l => l.id === loadoutId)?.loadout_name
        : 'None';
      toast.success(`Active loadout: ${loadoutName}`);
    }
  });

  const handleSetActiveLoadout = (loadoutId: string | null) => {
    if (!onLoadoutsUpdate) return;
    setActiveLoadoutMutation.mutate(loadoutId);
  };

  const renderRow = (item: Equipment, isChild: boolean = false, dragHandle?: React.ReactNode) => {
    // Check if this equipment is in the active loadout (or if no loadout is active)
    const isInActiveLoadout = isEquipmentInActiveLoadout(item.fighter_equipment_id, loadouts, activeLoadoutId);
    // Apply muted styling if a loadout is active and this equipment is not in it
    const shouldMute = activeLoadoutId !== null && !isInActiveLoadout;
    const mutedClass = shouldMute ? "text-muted-foreground" : "";

    return (
      <tr
        key={item.fighter_equipment_id || `${item.equipment_id}-${item.equipment_name}`}
        className={isChild ? "border-b bg-muted/20" : "border-b"}
      >
        <td className="px-1 py-1">
          <div className="flex items-center gap-1">
            {dragHandle}
            <EquipmentTooltipTrigger item={item} className="block w-full" editionSlug={editionSlug}>
              <>
                {isChild && <span className="text-muted-foreground mr-1" style={{ position: 'relative', top: '-4px' }}><TbCornerLeftUp className="inline" /></span>}
                <span className={`${isChild ? "text-sm" : ""} ${mutedClass}`}>{item.equipment_name}</span>
              </>
            </EquipmentTooltipTrigger>
          </div>
        </td>
        <td className="px-1 py-1 text-right">
          <div className="flex items-center justify-end gap-1">
            {item.cost_resource_name && item.cost_resource_amount != null && (
              <div
                className="min-w-6 h-6 rounded-full flex items-center justify-center bg-amber-500 text-white px-1.5 cursor-help"
                data-tooltip-id="exotic-beast-cost-tooltip"
                data-tooltip-content={item.cost_resource_name}
              >
                <span className="text-[10px] font-medium">{item.cost_resource_amount}</span>
              </div>
            )}
            {item.beast_cost_breakdown ? (
              <span
                className={`${isChild ? "text-sm" : ""} ${mutedClass} cursor-help`}
                data-tooltip-id="exotic-beast-cost-tooltip"
                data-tooltip-cost-base={item.beast_cost_breakdown.base}
                data-tooltip-cost-advancements={item.beast_cost_breakdown.advancements}
                data-tooltip-cost-equipment={item.beast_cost_breakdown.equipment}
                data-tooltip-cost-total={item.beast_cost_breakdown.total}
              >
                {item.cost}*
              </span>
            ) : (
              <span className={`${isChild ? "text-sm" : ""} ${mutedClass}`}>{item.cost ?? '-'}</span>
            )}
          </div>
        </td>
      <td className="px-1 py-1">
        <div className="flex justify-end gap-1">
          {item.is_editable && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => handleOpenUpgradeModal(item)}
              disabled={!userPermissions.canEdit}
              className="text-xs px-1.5 w-7 h-6"
              title="Edit Equipment"
            >
              <LuSquarePen className="h-4 w-4" />
            </Button>
          )}
          {item.fighter_skill_id ? (
            // Comes with a skill: removed by deleting the skill, never sold or stashed
            <span className="text-muted-foreground text-sm italic whitespace-nowrap">
              {item.granted_by_skill_name || 'Skill'}
            </span>
          ) : !item.core_equipment && (
            <>
              {item.is_consumable && (
                <Button
                  variant="outline_remove"
                  size="sm"
                  onClick={() => setDeleteModalData({
                    id: item.fighter_equipment_id,
                    equipmentId: item.equipment_id,
                    name: item.equipment_name
                  })}
                  disabled={!userPermissions.canEdit}
                  className="text-xs px-1.5 w-7.5 h-6"
                  title="Consume / Remove"
                >
                  <MdOutlineRemoveCircleOutline className="h-4 w-4" />
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setStashModalData(item);
                }}
                disabled={!userPermissions.canEdit}
                className="text-xs px-1.5 w-7.5 h-6"
                title="Store in Stash"
              >
                <FaBox className="h-4 w-4" /> {/* Stash */}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setSellModalData(item);
                }}
                disabled={!userPermissions.canEdit}
                className="text-xs px-1.5 w-7.5 h-6"
                title="Sell"
              >
                <MdCurrencyExchange className="h-4 w-4" /> {/* Sell */}
              </Button>
            </>
          )}
        </div>
      </td>
    </tr>
    );
  };

  // Render equipment effects as child rows beneath the equipment they apply to
  // Show all effects; only editable ones can be removed
  const renderEffectRows = (item: Equipment) => {
    const allEffects = Object.values(fighterEffects).flat();
    const equipmentEffects = allEffects
      .filter((e) => e.fighter_equipment_id === item.fighter_equipment_id)
      .sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity));

    if (equipmentEffects.length === 0) return null;

    // Check if parent equipment is in active loadout (effects should match parent's muted state)
    const isInActiveLoadout = isEquipmentInActiveLoadout(item.fighter_equipment_id, loadouts, activeLoadoutId);
    const shouldMute = activeLoadoutId !== null && !isInActiveLoadout;
    const mutedClass = shouldMute ? "text-muted-foreground" : "";

    return equipmentEffects.map((effect) => {
      const typeData = typeof effect.type_specific_data === 'string'
        ? null
        : effect.type_specific_data;

      return (
        <tr
          key={`${item.fighter_equipment_id}-effect-${effect.id}`}
          className="border-b bg-muted/20"
        >
          <td className="px-1 py-1">
            <span className="text-muted-foreground mr-1" style={{ position: 'relative', top: '-4px' }}>
              <TbCornerLeftUp className="inline" />
            </span>
            <span className={`text-sm ${mutedClass}`}>
              {effect.effect_name}
            </span>
          </td>
          <td className="px-1 py-1 text-right">
            <span className={`text-sm ${mutedClass}`}>
              {typeof typeData === 'object' && typeData?.credits_increase != null
                ? typeData.credits_increase
                : '-'}
            </span>
          </td>
          <td className="px-1 py-1">
            <div className="flex justify-end gap-1">
              {typeData?.is_editable === true && (
                <Button
                  variant="outline_remove"
                  size="sm"
                  onClick={() => {
                    setDeleteEffectModalData({
                      effectId: effect.id,
                      fighterEquipmentId: item.fighter_equipment_id,
                      effectName: effect.effect_name,
                      creditsIncrease: typeof typeData === 'object' && typeof typeData?.credits_increase === 'number' ? typeData.credits_increase : 0
                    });
                  }}
                  disabled={!userPermissions.canEdit || deleteEffectMutation.isPending}
                  className="text-xs px-1.5 w-7.5 h-6"
                  title="Delete"
                >
                  <LuTrash2 className="h-4 w-4" />
                </Button>
              )}
            </div>
          </td>
        </tr>
      );
    });
  };

  // Helper to render a parent item, its effects (if any), and its children
  const renderItemWithChildren = (item: Equipment, index: number) => {
    const children = equipmentTree.get(item.fighter_equipment_id) || [];
    return (
      <SortableEquipment
        key={item.fighter_equipment_id}
        id={item.fighter_equipment_id}
        index={index}
        name={item.equipment_name}
        canReorder={canReorder}
        disabled={hasUnsavedItem}
      >
        {(dragHandle) => (
          <>
            {renderRow(item, false, dragHandle)}
            {renderEffectRows(item)}
            {children.map(child => renderRow(child, true))}
          </>
        )}
      </SortableEquipment>
    );
  };

  return (
    <>
      <div className="mt-4">
        <div className="flex flex-wrap justify-between items-center mb-2">
          <h2 className="text-xl md:text-2xl font-bold">Equipment</h2>
          <div className="flex gap-2">
            <Button
              variant="outline"
              onClick={() => setShowLoadoutsModal(true)}
              disabled={!userPermissions.canEdit}
            >
              Loadouts
            </Button>
            <Button
              onClick={onAddEquipment}
              className="bg-neutral-900 hover:bg-gray-800 text-white"
              disabled={!userPermissions.canEdit}
            >
              Add
            </Button>
          </div>
        </div>

        {/* Loadouts Display */}
        {loadouts && loadouts.length > 0 && (
          <div className="mb-1 flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium text-muted-foreground">Loadouts:</span>
            <div className="flex items-center gap-2 flex-wrap">
              <Badge
                variant={activeLoadoutId === null ? 'default' : 'outline'}
                className="cursor-pointer hover:opacity-80 transition-opacity"
                onClick={() => handleSetActiveLoadout(null)}
                title="Show all equipment"
              >
                None
              </Badge>
              {loadouts.map((loadout) => (
                <Badge
                  key={loadout.id}
                  variant={activeLoadoutId === loadout.id ? 'default' : 'outline'}
                  className="cursor-pointer hover:opacity-80 transition-opacity"
                  onClick={() => handleSetActiveLoadout(loadout.id)}
                  title={`Set ${loadout.loadout_name} as active loadout`}
                >
                  {loadout.loadout_name}
                </Badge>
              ))}
            </div>
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full table-auto">
            {(equipment?.length > 0) && (
              <thead>
                <tr className="bg-muted">
                  <th className="px-1 py-1 text-left w-[75%]">Name</th>
                  <th className="px-1 py-1 text-right">Cost</th>
                  <th className="px-1 py-1 text-right">Action</th>
                </tr>
              </thead>
            )}
            {!equipment?.length && (
              <tbody>
                <tr>
                  <td colSpan={3} className="text-muted-foreground italic text-center py-4">
                    No equipment yet.
                  </td>
                </tr>
              </tbody>
            )}
            {equipmentGroups.map(({ type, items }, groupIndex) => (
              <React.Fragment key={type}>
                {groupIndex > 0 && (
                  <tbody>
                    <tr>
                      <td colSpan={3} className="p-0 border-t-8 border-muted" />
                    </tr>
                  </tbody>
                )}
                <SortableEquipmentGroup items={items} onReorder={handleReorder} renderItem={renderItemWithChildren} />
              </React.Fragment>
            ))}
          </table>
        </div>
      </div>

      {deleteModalData && (
        <Modal
          title="Delete Equipment"
          content={
            <div>
              <p>Are you sure you want to delete <strong>{deleteModalData.name}</strong>?</p>
              <br />
              <p className="text-sm text-red-600">
                <strong>Warning:</strong> This does not refund the cost of the equipment and the removal is permanent.
              </p>
            </div>
          }
          onClose={() => setDeleteModalData(null)}
          onConfirm={() => { void handleDeleteEquipment(deleteModalData.id, deleteModalData.equipmentId); return true; }}
        />
      )}

      {sellModalData && (
        <SellConfirmModal
          itemName={sellModalData.equipment_name}
          initialCost={
            sellModalData.cost_resource_name
              ? (sellModalData.cost_resource_amount ?? 0)
              : sellModalData.beast_cost_breakdown
                ? sellModalData.beast_cost_breakdown.base + sellModalData.beast_cost_breakdown.equipment
                : costOf(withGranted(sellModalData))
          }
          showD6Roll={!sellModalData.cost_resource_name}
          editionSlug={editionSlug}
          costLabel={sellModalData.cost_resource_name || 'Cost'}
          onClose={() => setSellModalData(null)}
          onConfirm={(cost) => { void handleSellEquipment(
            sellModalData.fighter_equipment_id,
            sellModalData.equipment_id,
            sellModalData.cost_resource_name ? 0 : cost
          ); }}
        />
      )}

      {stashModalData && (
        <Modal
          title="Move to Gang Stash"
          content={`Are you sure you want to move ${stashModalData.equipment_name} to the gang stash?`}
          onClose={() => setStashModalData(null)}
          onConfirm={() => { void handleStashEquipment(
            stashModalData.fighter_equipment_id,
            stashModalData.equipment_id
          ); return true; }}
        />
      )}

      {upgradeModalData && (
        <Modal
          title={`Edit: ${upgradeModalData.equipment_name}`}
          helper="Select effects to apply to this equipment"
          onClose={() => {
            setUpgradeModalData(null);
            setUpgradeEffectTypes([]);
            setIsUpgradeValid(false);
          }}
          onConfirm={handleConfirmEffects}
          confirmDisabled={!isUpgradeValid}
          width="lg"
        >
          {loadingEffects ? (
            <div className="flex justify-center py-8">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-foreground"></div>
            </div>
          ) : upgradeEffectTypes.length === 0 ? (
            <div className="p-4">
              <p className="text-muted-foreground italic text-center py-8">
                No effects available for this equipment.
              </p>
            </div>
          ) : (
            <FighterEffectSelection
              ref={effectSelectionRef}
              equipmentId={upgradeModalData.equipment_id}
              effectTypes={upgradeEffectTypes}
              onSelectionComplete={() => {}}
              onCancel={() => {
                setUpgradeModalData(null);
                setUpgradeEffectTypes([]);
                setIsUpgradeValid(false);
              }}
              onValidityChange={setIsUpgradeValid}
            />
          )}
        </Modal>
      )}

      {deleteEffectModalData && (
        <Modal
          title="Delete Effect"
          content={
            <div>
              <p>Are you sure you want to delete <strong>{deleteEffectModalData.effectName}</strong>?</p>
              <br />
              <p className="text-sm text-red-600">
                This action cannot be undone.
              </p>
            </div>
          }
          onClose={() => setDeleteEffectModalData(null)}
          onConfirm={handleConfirmDeleteEffect}
        />
      )}

      {showLoadoutsModal && (
        <FighterLoadoutsModal
          fighterId={fighterId}
          gangId={gangId}
          equipment={equipment}
          loadouts={loadouts}
          activeLoadoutId={activeLoadoutId}
          fighterBaseCost={fighterCredits - (equipment?.reduce((sum, eq) => sum + (eq.cost ?? 0), 0) || 0)}
          onClose={() => setShowLoadoutsModal(false)}
          onLoadoutsUpdate={(updatedLoadouts, newActiveLoadoutId) => {
            onLoadoutsUpdate?.(updatedLoadouts, newActiveLoadoutId);
            setShowLoadoutsModal(false);
          }}
        />
      )}

      <Tooltip
        id="exotic-beast-cost-tooltip"
        place="top"
        className="bg-neutral-900! text-white! text-xs! z-[2000]!"
        delayHide={100}
        clickable={true}
        render={renderExoticBeastCostTooltip}
        style={{
          padding: '6px',
          maxWidth: '24rem'
        }}
      />
    </>
  );
}
