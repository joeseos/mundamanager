import {
  EquipmentOption,
  DefaultEquipment,
  EquipmentSelectionDataModel,
  EquipmentSelectionItem,
  NormalizedEquipmentSelection,
  FighterTypeOption,
} from '@/types/fighter-type';

/**
 * Shape of a selected-equipment item as sent to the addFighterToGang server action.
 * Shared by the roster and gang-addition fighter-add flows.
 */
export interface SelectedEquipmentItem {
  equipment_id: string;
  cost: number;
  quantity: number;
  is_editable?: boolean;
  /**
   * Key of the normalized selection category this item came from. Categories can
   * offer the same equipment ids, so picker handlers scope their edits by this key
   * instead of by equipment_id. Client-only; the server ignores it.
   */
  selection_key?: string;
}

/**
 * Normalize the RPC `equipment_selection` payload (nested array format) into the
 * UI-keyed map the fighter-add equipment picker renders from.
 */
export function normalizeEquipmentSelection(
  equipmentSelection: EquipmentSelectionDataModel | null | undefined
): NormalizedEquipmentSelection {
  if (
    equipmentSelection &&
    typeof equipmentSelection === 'object' &&
    ['optional', 'optional_single', 'single', 'multiple'].some(k => k in equipmentSelection)
  ) {
    const result: NormalizedEquipmentSelection = {};
    let idCounter = 0;

    (['optional', 'optional_single', 'single', 'multiple'] as const).forEach(selectType => {
      const typeGroup = equipmentSelection[selectType];
      if (typeGroup && typeof typeGroup === 'object') {
        (['weapons', 'wargear'] as const).forEach(categoryName => {
          const categoryData = typeGroup[categoryName];
          if (Array.isArray(categoryData) && categoryData.length > 0) {
            const buildOptional = (source: EquipmentSelectionItem[], name: string) => {
              const defaults = source.filter(item => item.is_default);
              const allReplacements: EquipmentOption[] = [];

              // Collect all replacements from all defaults (deduplicated by id)
              defaults.forEach(defaultItem => {
                if (defaultItem.replacements && Array.isArray(defaultItem.replacements)) {
                  defaultItem.replacements.forEach(replacement => {
                    const existing = allReplacements.find(r => r.id === replacement.id);
                    if (existing) {
                      existing.quantity = Math.max(existing.quantity ?? 1, replacement.quantity || 1);
                    } else {
                      allReplacements.push({
                        id: replacement.id,
                        equipment_name: replacement.equipment_name,
                        equipment_type: replacement.equipment_type,
                        equipment_category: replacement.equipment_category,
                        cost: replacement.cost || 0,
                        quantity: replacement.quantity || 1,
                        is_editable: replacement.is_editable || false,
                      });
                    }
                  });
                }
              });

              const replacement_mode = defaults.find(item => item.replacement_mode)?.replacement_mode;

              return {
                name,
                select_type: selectType,
                default: defaults.map(item => ({
                  id: item.id,
                  equipment_name: item.equipment_name,
                  equipment_type: item.equipment_type,
                  equipment_category: item.equipment_category,
                  quantity: item.quantity || 1,
                  is_editable: item.is_editable || false,
                })),
                options: allReplacements,
                ...(replacement_mode ? { replacement_mode } : {}),
              };
            };

            const buildChoice = (source: EquipmentSelectionItem[], name: string) => ({
              name,
              select_type: selectType,
              default: [] as DefaultEquipment[],
              options: source.map(item => ({
                id: item.id,
                equipment_name: item.equipment_name,
                equipment_type: item.equipment_type,
                equipment_category: item.equipment_category,
                cost: item.cost || 0,
                is_editable: item.is_editable || false,
              })),
            });

            const capitalized = categoryName.charAt(0).toUpperCase() + categoryName.slice(1);
            const isOptionalType = selectType === 'optional' || selectType === 'optional_single';

            // Each inner array is a separate group
            categoryData.forEach((group, groupIndex) => {
              if (Array.isArray(group) && group.length > 0) {
                const key = `${categoryName}_${selectType}_${idCounter++}`;
                const name = `${capitalized} ${groupIndex + 1}`;
                result[key] = isOptionalType ? buildOptional(group, name) : buildChoice(group, name);
              }
            });
          }
        });
      }
    });
    return result;
  }

  // Fallback: return empty
  return {};
}

/** Infer an equipment category from its name when the API doesn't provide one. */
export function inferCategoryFromEquipmentName(name: string): string {
  const lowerName = name.toLowerCase();

  if (lowerName.includes('claw') ||
      lowerName.includes('baton') ||
      lowerName.includes('sword') ||
      lowerName.includes('hammer') ||
      lowerName.includes('fist') ||
      lowerName.includes('knife') ||
      lowerName.includes('blade')) {
    return 'Close Combat Weapons';
  }

  if (lowerName.includes('gun') ||
      lowerName.includes('pistol') ||
      lowerName.includes('shotgun') ||
      lowerName.includes('rifle') ||
      lowerName.includes('lasgun') ||
      lowerName.includes('blaster')) {
    return 'Special Weapons';
  }

  if (lowerName.includes('armour') ||
      lowerName.includes('armor') ||
      lowerName.includes('carapace')) {
    return 'Armour';
  }

  return 'Other Equipment';
}

/** Extract the cost-0 default equipment from a fighter type's equipment_selection. */
export function getDefaultEquipmentFromSelection(
  equipmentSelection: EquipmentSelectionDataModel | null | undefined
): SelectedEquipmentItem[] {
  const defaults: SelectedEquipmentItem[] = [];
  if (!equipmentSelection) return defaults;

  const normalizedSelection = normalizeEquipmentSelection(equipmentSelection);
  Object.entries(normalizedSelection).forEach(([categoryId, categoryData]) => {
    if (categoryData?.default && Array.isArray(categoryData.default)) {
      categoryData.default.forEach((item: DefaultEquipment) => {
        defaults.push({
          equipment_id: item.id,
          cost: 0, // Default equipment from equipment selections is always cost 0
          quantity: item.quantity || 1,
          is_editable: item.is_editable || false,
          selection_key: categoryId,
        });
      });
    }
  });

  return defaults;
}

/**
 * The base cost of a fighter type, honouring the delegation cost when the user has
 * opted into it (alliance delegations expose an alternate `delegation_cost`).
 */
export function getBaseCost(type: Pick<FighterTypeOption, 'total_cost' | 'delegation_cost'> | undefined, useDelegationCost: boolean): number {
  if (!type) return 0;
  if (useDelegationCost && type.delegation_cost != null) return type.delegation_cost;
  return type.total_cost || 0;
}

/** Default equipment that comes with a choice of items, e.g. an Outrider Quad and its weapon. */
export function choiceGrantDefaults(type?: FighterTypeOption): DefaultEquipment[] {
  // One pick per equipment id; the server gives every copy of the item that pick
  return (type?.default_equipment ?? []).filter((item, index, all) =>
    all.findIndex(other => other.id === item.id) === index &&
    item.grants_equipment?.selection_type === 'single_select' &&
    item.grants_equipment.options.length > 0
  );
}

/** Each choice starts on its cheapest option, the standard one (e.g. the harpoon launcher). */
export function defaultGrantPicks(type?: FighterTypeOption): Record<string, string[]> {
  return Object.fromEntries(choiceGrantDefaults(type).map(item => {
    const cheapest = item.grants_equipment!.options.reduce((min, opt) =>
      opt.additional_cost < min.additional_cost ? opt : min
    );
    return [item.id, [cheapest.equipment_id]];
  }));
}

/** Additional cost of the picked options */
export function grantPicksCost(type: FighterTypeOption | undefined, picks: Record<string, string[]>): number {
  const defaults = type?.default_equipment ?? [];
  return choiceGrantDefaults(type).reduce((sum, item) =>
    sum + defaults.filter(other => other.id === item.id).length * item.grants_equipment!.options
      .filter(opt => picks[item.id]?.includes(opt.equipment_id))
      .reduce((optSum, opt) => optSum + opt.additional_cost, 0),
  0);
}
