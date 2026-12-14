export type CampaignTradeStatus = 'open' | 'fulfilled' | 'declined' | 'cancelled';

export type CampaignTradeItemKind =
  | 'captive'
  | 'equipment'
  | 'credits'
  | 'reputation'
  | 'campaign_resource'
  | 'custom';

export type CampaignTradeShape = 'direct' | 'listing' | 'bid';

export type CampaignTradeKind = 'selling' | 'looking-for' | 'direct' | 'return' | 'bid';

export interface CampaignTradeItem {
  id: string;
  kind: CampaignTradeItemKind;
  giving_gang_id: string;
  fighter_id: string | null;
  amount: number | null;
  campaign_type_resource_id: string | null;
  campaign_resource_id: string | null;
  description: string | null;
}

export interface CampaignTrade {
  id: string;
  campaign_id: string;
  proposer_gang_id: string;
  proposer_gang_name: string;
  counterparty_gang_id: string | null;
  counterparty_gang_name: string | null;
  parent_trade_id: string | null;
  title: string;
  note: string | null;
  status: CampaignTradeStatus;
  created_at: string;
  updated_at: string | null;
  items: CampaignTradeItem[];
}

export const campaignTradeStatusLabels: Record<CampaignTradeStatus, string> = {
  open: 'Open',
  fulfilled: 'Fulfilled',
  declined: 'Declined',
  cancelled: 'Cancelled',
};

export const campaignTradeStatusColors: Record<CampaignTradeStatus, string> = {
  open: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  fulfilled: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
  declined: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  cancelled: 'bg-muted text-muted-foreground',
};

export const fighterLockedInTradeNote = 'This fighter is listed in an open campaign trade.';

/** Fighters (captives) in open trades: their items stay locked until the trade resolves. */
export function tradeLockedFighterIds(trades: CampaignTrade[]): Set<string> {
  return new Set(
    trades
      .filter((trade) => trade.status === 'open')
      .flatMap((trade) => trade.items.map((item) => item.fighter_id))
      .filter((id): id is string => !!id)
  );
}

/** Same cap as custom item descriptions (DESCRIPTION_MAX_LENGTH) */
export const TRADE_NOTE_MAX_LENGTH = 400;

export const captiveAlignmentNote =
  'Law Abiding gangs cannot normally trade captives to Outlaw gangs.';

export const campaignTradeKindLabels: Record<CampaignTradeKind, string> = {
  selling: 'Selling',
  'looking-for': 'Looking for',
  direct: 'Selling: direct',
  return: 'Ransom offer',
  bid: 'Offer',
};

export function isPaymentKind(kind: CampaignTradeItemKind): boolean {
  return kind === 'credits' || kind === 'reputation' || kind === 'campaign_resource';
}

export function campaignTradeShape(
  trade: Pick<CampaignTrade, 'parent_trade_id' | 'counterparty_gang_id'>
): CampaignTradeShape {
  if (trade.parent_trade_id) return 'bid';
  if (!trade.counterparty_gang_id) return 'listing';
  return 'direct';
}

export function canMakeOffer(
  trade: Pick<CampaignTrade, 'parent_trade_id' | 'proposer_gang_id' | 'counterparty_gang_id'>,
  gangId: string
): boolean {
  if (trade.parent_trade_id) return false;
  return gangId !== trade.proposer_gang_id
    && (!trade.counterparty_gang_id || gangId === trade.counterparty_gang_id);
}

export function campaignTradeKind(trade: CampaignTrade): CampaignTradeKind {
  const shape = campaignTradeShape(trade);
  if (shape === 'bid') return 'bid';
  if (shape === 'direct') {
    // A captive's owner asking for it back: the counterparty (captor) gives the goods
    const returnRequest = trade.items.some(
      (item) => !isPaymentKind(item.kind) && item.giving_gang_id === trade.counterparty_gang_id
    );
    return returnRequest ? 'return' : 'direct';
  }
  const hasGoods = trade.items.some((item) => !isPaymentKind(item.kind));
  return hasGoods ? 'selling' : 'looking-for';
}
