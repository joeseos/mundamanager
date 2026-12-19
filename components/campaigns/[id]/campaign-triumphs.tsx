"use client"

import React, { useMemo, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { LuSquarePen, LuTrash2 } from 'react-icons/lu';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { Input } from '@/components/ui/input';
import Modal from '@/components/ui/modal';
import type { Battle, BattleParticipant } from '@/types/campaign';
import { getWinnerIds } from '@/utils/battle-winners';
import { compactGangTypeLabel } from '@/utils/gang-type-label';
import {
  TRIUMPH_MEASUREMENTS,
  getTriumphMeasurement,
  type CampaignCustomTriumph,
  type TriumphMeasurement,
} from '@/utils/campaigns/triumph-measurements';
import {
  createCampaignTriumph,
  deleteCampaignTriumph,
  updateCampaignTriumph,
} from '@/app/actions/campaigns/[id]/campaign-triumphs';

interface CampaignTriumph {
  id: string;
  triumph: string | null;
  criteria: string | null;
  campaign_type_id: string | null;
  created_at: string;
  updated_at: string | null;
}

interface TriumphMember {
  user_id: string;
  username?: string;
  gangs: {
    id: string;
    name: string;
    gang_type?: string;
    parent_gang_type_name?: string | null;
    gang_colour: string;
    rating?: number;
    wealth?: number;
    reputation?: number;
    allegiance?: {
      id: string;
      name: string;
      is_custom: boolean;
    } | null;
  }[];
}

interface TriumphTerritory {
  id: string;
  territory_name: string;
  gang_id: string | null;
}

interface GangOoaCount {
  gang_id: string;
  ooa_count: number;
}

interface CampaignTriumphsProps {
  campaignId: string;
  canManage: boolean;
  /** Custom campaigns show only the triumphs added to them, no standard leaderboards */
  isCustomCampaign: boolean;
  triumphs: CampaignTriumph[];
  customTriumphs: CampaignCustomTriumph[];
  /** The tab unmounts on switch, so the list lives in the page's state */
  onCustomTriumphsChange: (update: (customTriumphs: CampaignCustomTriumph[]) => CampaignCustomTriumph[]) => void;
  battles?: Battle[];
  members?: TriumphMember[];
  territories?: TriumphTerritory[];
  ooaCounts?: GangOoaCount[];
}

interface GangInfo {
  id: string;
  name: string;
  type: string;
  colour: string;
  playerId: string;
  playerName: string;
  allegianceName: string;
  rating: number;
  wealth: number;
  reputation: number;
}

interface RankedEntry {
  gangId: string;
  gangName: string;
  gangType: string;
  gangColour: string;
  playerId: string;
  playerName: string;
  value: number;
  rank: number;
}

interface RankedAllegianceEntry {
  name: string;
  victories: number;
  rank: number;
}

function parseBattleParticipants(battle: Battle): BattleParticipant[] {
  let participants = battle.participants;
  if (participants && typeof participants === 'string') {
    try { participants = JSON.parse(participants); } catch { participants = []; }
  }
  if (participants && Array.isArray(participants)) return participants;
  return [];
}

function applyCompetitionRanking(
  sorted: Array<{ gangId: string; gangName: string; gangType: string; gangColour: string; playerId: string; playerName: string; value: number }>,
): RankedEntry[] {
  const ranked: RankedEntry[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const rank = i === 0 || sorted[i].value !== sorted[i - 1].value ? i + 1 : ranked[i - 1].rank;
    if (rank > 3) break;
    ranked.push({ ...sorted[i], rank });
  }
  return ranked;
}

/**
 * Ranks per-gang values for a leaderboard. Only gangs currently in the
 * campaign are ranked: gangs that left or were deleted can't win a triumph.
 */
function rankGangValues(
  values: Iterable<readonly [string, number]>,
  gangMap: Map<string, GangInfo>,
): RankedEntry[] {
  const sorted = Array.from(values)
    .flatMap(([gangId, value]) => {
      const info = gangMap.get(gangId);
      if (!info || value <= 0) return [];
      return [{ gangId, gangName: info.name, gangType: info.type, gangColour: info.colour, playerId: info.playerId, playerName: info.playerName, value }];
    })
    .sort((a, b) => b.value - a.value);
  return applyCompetitionRanking(sorted);
}

export default function CampaignTriumphs({
  campaignId,
  canManage,
  isCustomCampaign,
  triumphs,
  customTriumphs,
  onCustomTriumphsChange,
  battles = [],
  members = [],
  territories = [],
  ooaCounts = [],
}: CampaignTriumphsProps) {
  // undefined: closed; null: adding; a triumph: editing it
  const [editing, setEditing] = useState<CampaignCustomTriumph | null | undefined>(undefined);
  const [deleting, setDeleting] = useState<CampaignCustomTriumph | null>(null);

  const gangMap = useMemo(() => {
    const map = new Map<string, GangInfo>();
    members.forEach(member => {
      member.gangs?.forEach(gang => {
        if (!map.has(gang.id)) {
          map.set(gang.id, {
            id: gang.id,
            name: gang.name,
            type: compactGangTypeLabel(gang.gang_type, gang.parent_gang_type_name) || '-',
            colour: gang.gang_colour || '#000000',
            playerId: member.user_id,
            playerName: member.username || 'Unknown',
            allegianceName: gang.allegiance?.name || '',
            rating: gang.rating || 0,
            wealth: gang.wealth || 0,
            reputation: gang.reputation || 0,
          });
        }
      });
    });
    return map;
  }, [members]);

  const victoriesByAllegiance = useMemo(() => {
    const counts = new Map<string, number>();
    battles.forEach(battle => {
      // Score +1 per battle per allegiance, regardless of how many co-winners
      // share that allegiance. A battle is one event — two gangs from the same
      // allegiance co-winning shouldn't inflate the allegiance's tally.
      const allegiancesThisBattle = new Set<string>();
      getWinnerIds(battle).forEach((winnerId) => {
        const gang = gangMap.get(winnerId);
        const allegiance = gang?.allegianceName || '';
        if (!allegiance) return;
        allegiancesThisBattle.add(allegiance);
      });
      allegiancesThisBattle.forEach((allegiance) => {
        counts.set(allegiance, (counts.get(allegiance) || 0) + 1);
      });
    });
    const sorted = Array.from(counts.entries())
      .map(([name, victories]) => ({ name, victories }))
      .sort((a, b) => b.victories - a.victories);
    const ranked: RankedAllegianceEntry[] = [];
    for (let i = 0; i < sorted.length; i++) {
      const rank = i === 0 || sorted[i].victories !== sorted[i - 1].victories ? i + 1 : ranked[i - 1].rank;
      ranked.push({ ...sorted[i], rank });
    }
    return ranked;
  }, [battles, gangMap]);

  const topByTerritories = useMemo(() => {
    const counts = new Map<string, number>();
    territories.forEach(t => {
      if (!t.gang_id) return;
      counts.set(t.gang_id, (counts.get(t.gang_id) || 0) + 1);
    });
    return rankGangValues(counts, gangMap);
  }, [territories, gangMap]);

  const topByBattlesFought = useMemo(() => {
    const counts = new Map<string, number>();
    battles.forEach(battle => {
      const participants = parseBattleParticipants(battle);
      participants.forEach(p => {
        if (!p.gang_id) return;
        counts.set(p.gang_id, (counts.get(p.gang_id) || 0) + 1);
      });
    });
    return rankGangValues(counts, gangMap);
  }, [battles, gangMap]);

  const topByVictories = useMemo(() => {
    const counts = new Map<string, number>();
    battles.forEach(battle => {
      // Each flagged winner gets one victory per battle.
      getWinnerIds(battle).forEach((winnerId) => {
        counts.set(winnerId, (counts.get(winnerId) || 0) + 1);
      });
    });
    return rankGangValues(counts, gangMap);
  }, [battles, gangMap]);

  const topByOoa = useMemo(
    () => rankGangValues(ooaCounts.map(c => [c.gang_id, c.ooa_count] as const), gangMap),
    [ooaCounts, gangMap]
  );

  const topByWealth = useMemo(
    () => rankGangValues(Array.from(gangMap.values(), g => [g.id, g.wealth] as const), gangMap),
    [gangMap]
  );

  const topByReputation = useMemo(
    () => rankGangValues(Array.from(gangMap.values(), g => [g.id, g.reputation] as const), gangMap),
    [gangMap]
  );

  const topByRating = useMemo(
    () => rankGangValues(Array.from(gangMap.values(), g => [g.id, g.rating] as const), gangMap),
    [gangMap]
  );

  const gangRankings: Record<Exclude<TriumphMeasurement, 'allegiance_victories'>, RankedEntry[]> = {
    territories: topByTerritories,
    battles_fought: topByBattlesFought,
    victories: topByVictories,
    ooa_caused: topByOoa,
    rating: topByRating,
    wealth: topByWealth,
    reputation: topByReputation,
  };

  /** The standings table for a measurement, or null while nobody scores */
  const renderStandings = (measurement: TriumphMeasurement) => {
    if (measurement === 'allegiance_victories') {
      return victoriesByAllegiance.length > 0 ? <AllegianceTable rows={victoriesByAllegiance} /> : null;
    }
    const entries = gangRankings[measurement];
    return entries.length > 0
      ? <RankedTable entries={entries} valueLabel={getTriumphMeasurement(measurement).valueLabel} />
      : null;
  };

  const handleSaved = (saved: CampaignCustomTriumph) => {
    onCustomTriumphsChange((list) =>
      list.some((t) => t.id === saved.id)
        ? list.map((t) => (t.id === saved.id ? saved : t))
        : [...list, saved]
    );
  };

  const handleDelete = async () => {
    if (!deleting) return false;
    const result = await deleteCampaignTriumph({ campaignId, triumphId: deleting.id });
    if (!result.success) {
      toast.error(result.error || 'Failed to delete triumph');
      return false;
    }
    const deletedId = deleting.id;
    onCustomTriumphsChange((list) => list.filter((t) => t.id !== deletedId));
    toast.success('Triumph deleted');
    return true;
  };

  const showActions = canManage && customTriumphs.length > 0;

  // The campaign type's triumphs, then the campaign's own (editable) ones
  const triumphRows = [
    ...triumphs.map((t) => ({ id: t.id, name: t.triumph, criteria: t.criteria, custom: null })),
    ...customTriumphs.map((t) => ({ id: t.id, name: t.triumph, criteria: getTriumphMeasurement(t.measurement).label, custom: t })),
  ];

  return (
    <>
      <div className="flex justify-between items-start mb-4">
        <h2 className="text-xl md:text-2xl font-bold">Triumphs</h2>
        {canManage && (
          <Button
            className="bg-neutral-900 hover:bg-gray-800 text-white shrink-0"
            onClick={() => setEditing(null)}
          >
            Add
          </Button>
        )}
      </div>

      <div className="space-y-8">
        {/* Triumphs definitions table */}
        {triumphRows.length > 0 ? (
          <div className="rounded-md border overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-muted border-b">
                  <th className="w-2/5 px-4 py-2 text-left font-medium whitespace-nowrap">Triumph</th>
                  <th className="w-3/5 px-4 py-2 text-left font-medium whitespace-nowrap">Criteria</th>
                  {showActions && <th className="w-[100px] px-4 py-2" />}
                </tr>
              </thead>
              <tbody>
                {triumphRows.map(({ id, name, criteria, custom }) => (
                  <tr key={id} className="border-b last:border-0">
                    <td className="w-2/5 px-4 py-2">
                      <span className="font-medium">{name}</span>
                    </td>
                    <td className="w-3/5 px-4 py-2">
                      {criteria}
                    </td>
                    {showActions && (
                      <td className="w-[100px] px-2 py-2 text-right">
                        {custom && <div className="flex items-center justify-end gap-1">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setEditing(custom)}
                            className="h-8 w-8 p-0"
                            aria-label="Edit triumph"
                          >
                            <LuSquarePen className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="outline_remove"
                            size="sm"
                            onClick={() => setDeleting(custom)}
                            className="h-8 w-8 p-0"
                            aria-label="Delete triumph"
                          >
                            <LuTrash2 className="h-4 w-4" />
                          </Button>
                        </div>}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="text-muted-foreground italic text-center p-4">
            {isCustomCampaign ? 'No triumphs added to this campaign.' : 'No triumphs available for this campaign type.'}
          </div>
        )}

        {/* The campaign's own triumphs, each ranked by its measurement */}
        {customTriumphs.map((triumph) => (
          <div key={triumph.id}>
            <div className="flex items-baseline justify-between gap-2 mb-3">
              <h3 className="text-lg font-bold">{triumph.triumph}</h3>
              <span className="text-xs font-normal text-muted-foreground whitespace-nowrap">
                {getTriumphMeasurement(triumph.measurement).label}
              </span>
            </div>
            {renderStandings(triumph.measurement) ?? (
              <div className="text-muted-foreground italic text-center p-4">No standings yet.</div>
            )}
          </div>
        ))}

        {!isCustomCampaign && STANDARD_LEADERBOARDS.map(({ title, measurement }) => {
          const standings = renderStandings(measurement);
          return standings && (
            <div key={measurement}>
              <h3 className="text-lg font-bold mb-3">{title}</h3>
              {standings}
            </div>
          );
        })}
      </div>

      {editing !== undefined && (
        <CustomTriumphModal
          campaignId={campaignId}
          triumph={editing}
          onClose={() => setEditing(undefined)}
          onSaved={handleSaved}
        />
      )}

      {deleting && (
        <Modal
          title="Delete Triumph"
          content={`Are you sure you want to delete ${deleting.triumph}?`}
          onClose={() => setDeleting(null)}
          onConfirm={handleDelete}
          confirmText="Delete"
        />
      )}
    </>
  );
}

const STANDARD_LEADERBOARDS: Array<{ title: string; measurement: TriumphMeasurement }> = [
  { title: 'Victories by Allegiance', measurement: 'allegiance_victories' },
  { title: 'Top Gangs by Territories Controlled', measurement: 'territories' },
  { title: 'Top Gangs by Battles Fought', measurement: 'battles_fought' },
  { title: 'Top Gangs by Victories', measurement: 'victories' },
  { title: 'Top Gangs by OOA Caused', measurement: 'ooa_caused' },
  { title: 'Top Gangs by Rating', measurement: 'rating' },
  { title: 'Top Gangs by Wealth', measurement: 'wealth' },
  { title: 'Top Gangs by Reputation', measurement: 'reputation' },
];

function CustomTriumphModal({
  campaignId,
  triumph,
  onClose,
  onSaved,
}: {
  campaignId: string;
  /** null when adding */
  triumph: CampaignCustomTriumph | null;
  onClose: () => void;
  onSaved: (triumph: CampaignCustomTriumph) => void;
}) {
  const [name, setName] = useState(triumph?.triumph ?? '');
  const [measurement, setMeasurement] = useState<TriumphMeasurement | ''>(triumph?.measurement ?? '');

  const handleSave = async () => {
    if (!measurement) return false;
    const params = { campaignId, triumph: name, measurement };
    const result = triumph
      ? await updateCampaignTriumph({ ...params, triumphId: triumph.id })
      : await createCampaignTriumph(params);
    if (!result.success) {
      toast.error(result.error);
      return false;
    }
    onSaved(result.data);
    toast.success(triumph ? 'Triumph updated' : 'Triumph added');
    return true;
  };

  return (
    <Modal
      title={triumph ? 'Edit Triumph' : 'Add Triumph'}
      onClose={onClose}
      onConfirm={handleSave}
      confirmText={triumph ? 'Save' : 'Add'}
      confirmDisabled={!name.trim() || !measurement}
      content={
        <div className="space-y-4">
          <div>
            <label htmlFor="triumph-name" className="block text-sm font-medium text-muted-foreground mb-1">
              Name *
            </label>
            <Input
              id="triumph-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={100}
              placeholder="e.g. Slaughterer"
            />
          </div>
          <div>
            <label htmlFor="triumph-measurement" className="block text-sm font-medium text-muted-foreground mb-1">
              Measurement *
            </label>
            <Combobox
              id="triumph-measurement"
              value={measurement}
              onValueChange={(value) => setMeasurement(value as TriumphMeasurement)}
              options={TRIUMPH_MEASUREMENTS.map((m) => ({ value: m.key, label: m.label }))}
              placeholder="Select what the triumph ranks"
            />
          </div>
        </div>
      }
    />
  );
}

function AllegianceTable({ rows }: { rows: RankedAllegianceEntry[] }) {
  return (
    <div className="rounded-md border overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="bg-muted border-b">
            <th className="w-16 px-4 py-2 font-medium">
              <div className="flex justify-center">Rank</div>
            </th>
            <th className="px-4 py-2 text-left font-medium">Allegiance</th>
            <th className="px-4 py-2 text-right font-medium">Victories</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.name} className="border-b last:border-0">
              <td className="w-16 px-4 py-2 align-middle">
                <div className="flex justify-center font-medium">{formatRank(row.rank)}</div>
              </td>
              <td className="px-4 py-2 font-medium">{row.name}</td>
              <td className="px-4 py-2 text-right font-medium">{row.victories}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RankedTable({ entries, valueLabel }: { entries: RankedEntry[]; valueLabel: string }) {
  return (
    <div className="rounded-md border overflow-x-auto overscroll-x-contain">
      {/*
        table-auto + min-width: wide tables scroll horizontally on narrow viewports instead of
        squeezing columns (table-fixed + w-full caused cramped layouts on mobile).
      */}
      <table className="w-full min-w-[36rem] table-auto text-xs sm:min-w-0 sm:text-sm">
        <thead>
          <tr className="bg-muted border-b">
            <th className="w-[3rem] min-w-[3rem] max-w-[3rem] shrink-0 px-0 py-2 font-medium sm:px-1">
              <div className="flex justify-center">Rank</div>
            </th>
            <th className="w-[12rem] min-w-[12rem] max-w-[12rem] shrink-0 px-4 py-2 text-left font-medium sm:w-[18rem] sm:min-w-[18rem] sm:max-w-[18rem] sm:px-6">Gang</th>
            <th className="w-[14rem] min-w-[14rem] max-w-[14rem] shrink-0 px-2 py-2 text-left font-medium sm:px-4">Type</th>
            <th className="min-w-[6rem] px-2 py-2 text-left font-medium sm:min-w-0 sm:px-4">Player</th>
            <th className="w-16 shrink-0 whitespace-nowrap px-2 py-2 text-right font-medium sm:w-24 sm:px-4">{valueLabel}</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <tr key={entry.gangId} className="border-b last:border-0">
              <td className="align-top w-[3rem] min-w-[3rem] max-w-[3rem] shrink-0 px-0 py-2 sm:px-1">
                <div className="flex justify-center font-medium">{formatRank(entry.rank)}</div>
              </td>
              <td className="align-top w-[12rem] min-w-[12rem] max-w-[12rem] shrink-0 px-2 py-2 sm:w-[18rem] sm:min-w-[18rem] sm:max-w-[18rem] sm:px-4">
                <span className="inline-flex max-w-full" style={{ color: entry.gangColour }}>
                  <Link
                    href={`/gang/${entry.gangId}`}
                    prefetch={false}
                    className="inline-flex max-w-full hover:text-muted-foreground transition-colors"
                  >
                    <Badge
                      variant="outline"
                      className="h-auto max-w-full cursor-pointer whitespace-normal break-words border-transparent bg-muted px-2.5 py-1 text-left text-[0.7rem] font-semibold text-inherit hover:bg-muted/80 sm:text-xs"
                    >
                      {entry.gangName}
                    </Badge>
                  </Link>
                </span>
              </td>
              <td className="align-top w-[14rem] min-w-[14rem] max-w-[14rem] shrink-0 px-2 py-2 sm:px-4">
                <span className="block truncate text-muted-foreground" title={entry.gangType || '-'}>
                  {entry.gangType || '-'}
                </span>
              </td>
              <td className="align-top min-w-0 px-2 py-2 sm:px-4">
                {entry.playerId ? (
                  <Link
                    href={`/user/${entry.playerId}`}
                    prefetch={false}
                    className="text-xs font-medium hover:text-muted-foreground transition-colors sm:text-sm"
                  >
                    {entry.playerName || 'Unknown'}
                  </Link>
                ) : (
                  <span className="text-xs sm:text-sm">{entry.playerName || 'Unknown'}</span>
                )}
              </td>
              <td className="align-top w-16 shrink-0 whitespace-nowrap px-2 py-2 text-right font-medium sm:w-24 sm:px-4">{entry.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function formatRank(rank: number): string {
  switch (rank) {
    case 1: return '1st';
    case 2: return '2nd';
    case 3: return '3rd';
    default: return `${rank}th`;
  }
}
