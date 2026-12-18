/**
 * What a custom campaign triumph can rank by: the leaderboards the Triumphs tab
 * already computes. The keys match the CHECK on campaign_custom_triumphs.measurement.
 */
export const TRIUMPH_MEASUREMENTS = [
  { key: 'ooa_caused', label: 'Most OOA caused', valueLabel: 'OOA' },
  { key: 'victories', label: 'Most victories', valueLabel: 'Victories' },
  { key: 'battles_fought', label: 'Most battles fought', valueLabel: 'Battles' },
  { key: 'territories', label: 'Most territories controlled', valueLabel: 'Territories' },
  { key: 'rating', label: 'Highest rating', valueLabel: 'Rating' },
  { key: 'wealth', label: 'Highest wealth', valueLabel: 'Wealth' },
  { key: 'reputation', label: 'Highest reputation', valueLabel: 'Reputation' },
  { key: 'allegiance_victories', label: 'Most victories by allegiance', valueLabel: 'Victories' },
] as const;

export type TriumphMeasurement = (typeof TRIUMPH_MEASUREMENTS)[number]['key'];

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
