/**
 * Comparator for a fighter's equipment: the player's own order first, then the
 * items not placed yet, A–Z.
 */
export function byEquipmentOrder<T extends { sort_order?: number | null }>(nameOf: (item: T) => string) {
  return (a: T, b: T) => {
    if (a.sort_order != null && b.sort_order != null) return a.sort_order - b.sort_order;
    if (a.sort_order != null) return -1;
    if (b.sort_order != null) return 1;
    return nameOf(a).localeCompare(nameOf(b));
  };
}
