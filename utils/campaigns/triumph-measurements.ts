/**
 * What a custom campaign triumph can rank by. `value` is the number the Triumphs tab
 * works out per gang (or allegiance), `order` whether the highest or the lowest one
 * leads. The keys match the CHECK on campaign_custom_triumphs.measurement.
 */
export const TRIUMPH_MEASUREMENTS = [
  { key: 'ooa_caused', label: 'Most OOA caused', valueLabel: 'OOA', value: 'ooa_caused', order: 'highest' },
  { key: 'ooa_suffered', label: 'Most OOA suffered', valueLabel: 'OOA', value: 'ooa_suffered', order: 'highest' },
  { key: 'victories', label: 'Most victories', valueLabel: 'Victories', value: 'victories', order: 'highest' },
  { key: 'losses', label: 'Most losses', valueLabel: 'Losses', value: 'losses', order: 'highest' },
  { key: 'battles_fought', label: 'Most battles fought', valueLabel: 'Battles', value: 'battles_fought', order: 'highest' },
  { key: 'least_battles_fought', label: 'Least battles fought', valueLabel: 'Battles', value: 'battles_fought', order: 'lowest' },
  { key: 'territories', label: 'Most territories controlled', valueLabel: 'Territories', value: 'territories', order: 'highest' },
  { key: 'least_territories', label: 'Least territories controlled', valueLabel: 'Territories', value: 'territories', order: 'lowest' },
  { key: 'rating', label: 'Highest rating', valueLabel: 'Rating', value: 'rating', order: 'highest' },
  { key: 'lowest_rating', label: 'Lowest rating', valueLabel: 'Rating', value: 'rating', order: 'lowest' },
  { key: 'wealth', label: 'Highest wealth', valueLabel: 'Wealth', value: 'wealth', order: 'highest' },
  { key: 'lowest_wealth', label: 'Lowest wealth', valueLabel: 'Wealth', value: 'wealth', order: 'lowest' },
  { key: 'reputation', label: 'Highest reputation', valueLabel: 'Reputation', value: 'reputation', order: 'highest' },
  { key: 'lowest_reputation', label: 'Lowest reputation', valueLabel: 'Reputation', value: 'reputation', order: 'lowest' },
  { key: 'allegiance_victories', label: 'Most victories by allegiance', valueLabel: 'Victories', value: 'allegiance_victories', order: 'highest' },
] as const;

export type TriumphMeasurement = (typeof TRIUMPH_MEASUREMENTS)[number]['key'];

/** The numbers worked out per gang; allegiance victories are ranked per allegiance */
export type GangTriumphValue = Exclude<(typeof TRIUMPH_MEASUREMENTS)[number]['value'], 'allegiance_victories'>;

export interface CampaignCustomTriumph {
  id: string;
  triumph: string;
  measurement: TriumphMeasurement;
}

export function isTriumphMeasurement(value: unknown): value is TriumphMeasurement {
  return TRIUMPH_MEASUREMENTS.some((m) => m.key === value);
}

export function getTriumphMeasurement(key: TriumphMeasurement) {
  return TRIUMPH_MEASUREMENTS.find((m) => m.key === key)!;
}
