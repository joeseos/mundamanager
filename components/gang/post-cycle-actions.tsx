'use client';

import { useMemo, useState } from 'react';
import dynamic from 'next/dynamic';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Combobox } from '@/components/ui/combobox';
import Modal from '@/components/ui/modal';
import DiceRoller from '@/components/dice-roller';
import { FighterProps } from '@/types/fighter';
import type { FighterEffect } from '@/types/fighter-effect';
import type { GangTacticsCard, TacticsCard } from '@/types/tactics-card';
import { UserPermissions } from '@/types/user-permissions';
import { getFighterSubtypeSortRank } from '@/utils/fighterSubtypeRank';
import { formatFighterSubtypeDisplay } from '@/utils/fighterSubtypeDisplay';
import { tracksXp, xpTowardNextTier } from '@/utils/advancementRanks';
import { countsTowardRating } from '@/utils/fighter-status';
import {
  formatRollOutcomeLine,
  resolveInjuryFor,
  rollMedicalEscort,
  type MedicalEscortResult,
} from '@/utils/dice';
import {
  CHOP_SHOP_COST_PER_DAMAGE,
  CONNECTED_TRADE_POINTS,
  ENHANCE_WEAPON_EQUIPMENT_ID,
  FIT_BIONICS_COST_PER_INJURY,
  GOOD_STUFF_COST_PER_STEP,
  POST_CYCLE_ACTIONS,
  SUIT_EVOLUTION_KILL_COST,
  TRAIN_XP,
  assignmentCreditsDelta,
  canMakeConnectedVisit,
  canPerformPostCycleAction,
  effectNames,
  eligiblePostCycleActions,
  hasCriticalInjury,
  medicalEscortResultPossible,
  lastingDamagesOf,
  patientOf,
  postCycleAvailability,
  postCycleDiscount,
  removableLastingInjuriesOf,
  reputationIncome,
  rigGlitchesOf,
  spyrerItems,
  territoryIncome,
  tradePointsText,
  tradingPostTradePoints,
  validatePostCycleAssignment,
  type PostCycleActionId,
  type PostCycleAssignment,
  type SuitEvolutionPick,
} from '@/utils/postCycleActions';
import {
  applyPostCycleSequence,
  getEquipmentUpgrades,
  type PostCycleFighterChange,
} from '@/app/actions/post-cycle-actions';

const TacticsCardPicker = dynamic(() => import('@/components/gang/tactics-card-picker'), { ssr: false });

interface PostCycleActionsProps {
  gangId: string;
  editionSlug?: string | null;
  fighters: FighterProps[];
  gangCredits: number;
  /** gangs.reputation is nullable; NULL reads as 0, as on the gang card. */
  gangReputation: number | null;
  /** The gang's territories across its campaigns; credits is null when unset. */
  territories: Array<{
    id: string;
    territory_name: string;
    credits: number | null;
    controlled_gang_type_id: string | null;
    controlled_credits: number | null;
  }>;
  /** Gang facts the gang-specific actions and territory income depend on; see postCycleAvailability. */
  gangType?: string | null;
  gangTypeId?: string | null;
  parentGangTypeId?: string | null;
  isCustomGangType: boolean;
  gangSubtypes: Array<{ id: string; subtype: string }>;
  /** What the gang already holds, which Develop Tactics cannot pick again. */
  tacticsCards: GangTacticsCard[];
  userPermissions?: UserPermissions;
  onFighterUpdate?: (fighter: FighterProps, skipRatingUpdate?: boolean) => void;
  onGangFinancialsUpdate?: (financials: { credits: number; rating: number; wealth: number; trade_points?: number }) => void;
  onTacticsCardAdded?: (card: GangTacticsCard) => void;
}

/** A row may be half-filled, so it is not yet a PostCycleAssignment. */
interface RowState {
  action: PostCycleActionId;
  targetFighterId?: string;
  injuryIds: string[];
  /** Develop Tactics; the name is only for showing the pick. */
  tacticsCard?: Pick<TacticsCard, 'id' | 'name'>;
  /** Visit Chop Shop: the vehicle's Lasting Damage to repair. */
  damageIds?: string[];
  /** Enhance Weapon: the fighter's weapon and the upgrade it gets. */
  weaponId?: string;
  upgradeId?: string;
  /** Medical Escort: the +1s bought with I'll Use the Good Stuff, then the result and its D6 if rolled here. */
  goodStuff?: number;
  escortResult?: MedicalEscortResult;
  escortDie?: number;
  /** Suit Evolution: one Combobox value per pick, in order; see evolutionPick. */
  evolutions?: string[];
}

/** What each Good Stuff step buys on the D6 (1 Complications, 2-3 Stabilised, 4-6 Full Recovery). */
const GOOD_STUFF_OPTIONS = ['no Complications', '5 in 6 Full Recovery', 'Full Recovery'] as const;

/** Every Medical Escort result in table order, Stabilised once per 51-56 injury roll. */
const ESCORT_RESULTS: MedicalEscortResult[] = [
  { outcome: 'Complications' },
  ...[51, 52, 53, 54, 55, 56].map((injuryRoll) => ({ outcome: 'Stabilised' as const, injuryRoll })),
  { outcome: 'Full Recovery' },
];
const escortResultKey = (result: MedicalEscortResult) =>
  result.outcome === 'Stabilised' ? String(result.injuryRoll) : result.outcome;
/** The totals rollMedicalEscort gives for each result. */
const escortResultRange = (result: MedicalEscortResult) =>
  result.outcome === 'Stabilised'
    ? { min: result.injuryRoll, max: result.injuryRoll }
    : result.outcome === 'Complications'
      ? { min: 1, max: 1 }
      : { min: 4, max: 6 };

/** A Suit Evolution Combobox value: CLEAR_GLITCHES, or "<item id>:<upgrade id>". */
const CLEAR_GLITCHES = 'clear_glitches';
const evolutionPick = (value: string): SuitEvolutionPick => {
  if (value === CLEAR_GLITCHES) return { kind: 'clear_glitches' };
  const [itemId, upgradeId] = value.split(':');
  return { kind: 'augment', itemId, upgradeId };
};

/** Null while the row still lacks a pick its action needs. */
function toAssignment(fighterId: string, row: RowState): PostCycleAssignment | null {
  const { action, targetFighterId, injuryIds, tacticsCard, damageIds, weaponId, upgradeId, evolutions } = row;
  switch (action) {
    case 'medical_escort':
      return targetFighterId && row.escortResult
        ? { fighterId, action, targetFighterId, goodStuff: row.goodStuff, result: row.escortResult, die: row.escortDie }
        : null;
    case 'fit_bionics':
      return targetFighterId && injuryIds.length > 0
        ? { fighterId, action, targetFighterId, injuryIds }
        : null;
    case 'develop_tactics':
      return tacticsCard ? { fighterId, action, tacticsCardId: tacticsCard.id } : null;
    case 'visit_chop_shop':
      return damageIds?.length ? { fighterId, action, damageIds } : null;
    case 'enhance_weapon':
      return weaponId && upgradeId ? { fighterId, action, weaponId, upgradeId } : null;
    case 'suit_evolution':
      return evolutions?.length ? { fighterId, action, picks: evolutions.map(evolutionPick) } : null;
    default:
      return { fighterId, action };
  }
}

/** The gang page keeps fighters in state, so server changes are replayed onto them. */
function applyChange(fighter: FighterProps, change: PostCycleFighterChange): FighterProps {
  const next: FighterProps = { ...fighter };

  if (change.removedEffectIds?.length || change.addedInjury) {
    const removed = new Set(change.removedEffectIds ?? []);
    const keep = (effects: FighterEffect[]) => effects.filter((effect) => !removed.has(effect.id));
    const kept = keep(next.effects?.injuries ?? []);
    // Only a vehicle has these, repaired by Visit Chop Shop.
    const damages = next.effects?.['lasting damages'];
    // Cleared by a Spyrer's Suit Maintenance.
    const glitches = next.effects?.['rig-glitches'];

    next.effects = {
      ...next.effects,
      injuries: change.addedInjury ? [...kept, change.addedInjury] : kept,
      ...(damages && { 'lasting damages': keep(damages) }),
      ...(glitches && { 'rig-glitches': keep(glitches) }),
    };
  }

  if (change.killed !== undefined) next.killed = change.killed;
  if (change.recovery !== undefined) next.recovery = change.recovery;
  if (change.xpDelta) next.xp = (next.xp ?? 0) + change.xpDelta;

  return next;
}

function EffectChecklist({
  effects,
  selected,
  costEach,
  discount = 0,
  onChange,
  disabled,
  emptyText,
}: {
  effects: FighterEffect[];
  selected: string[];
  costEach: number;
  /** A Doc discount, taken off the total rather than each row. */
  discount?: number;
  onChange: (ids: string[]) => void;
  disabled: boolean;
  emptyText: string;
}) {
  if (effects.length === 0) {
    return <p className="text-xs italic text-muted-foreground">{emptyText}</p>;
  }

  const toggle = (id: string) =>
    onChange(
      selected.includes(id) ? selected.filter((existing) => existing !== id) : [...selected, id]
    );

  return (
    <div className="rounded-md border divide-y">
      {effects.map((effect) => (
        <label
          key={effect.id}
          className={`flex items-center gap-2 px-3 py-1.5 text-sm ${
            disabled ? '' : 'cursor-pointer hover:bg-muted'
          }`}
        >
          <Checkbox
            checked={selected.includes(effect.id)}
            onCheckedChange={() => toggle(effect.id)}
            disabled={disabled}
          />
          <span className="flex-1 min-w-0 truncate">{effect.effect_name}</span>
          <span className="text-xs text-muted-foreground">{costEach} credits</span>
        </label>
      ))}
      {discount > 0 && (
        <p className="px-3 py-1.5 text-xs text-muted-foreground">
          {discount} credits off the total, never below 0
        </p>
      )}
    </div>
  );
}

export default function PostCycleActions({
  gangId,
  editionSlug,
  fighters,
  gangCredits,
  gangReputation,
  territories,
  gangType,
  gangTypeId,
  parentGangTypeId,
  isCustomGangType,
  gangSubtypes,
  tacticsCards,
  userPermissions,
  onFighterUpdate,
  onGangFinancialsUpdate,
  onTacticsCardAdded,
}: PostCycleActionsProps) {
  /** The actions picked so far; nothing is applied until Confirm. */
  const [rows, setRows] = useState<Record<string, RowState>>({});
  /** Fighters making Connected's extra Visit Trading Post. */
  const [connectedIds, setConnectedIds] = useState<string[]>([]);
  const [applying, setApplying] = useState(false);
  /** Collect Income is taken on Confirm, before the fighters' actions. */
  const [collectReputation, setCollectReputation] = useState(false);
  const [collectTerritoryIds, setCollectTerritoryIds] = useState<string[]>([]);
  const [incomeFailure, setIncomeFailure] = useState<string | null>(null);
  /** Why an action failed on the last Confirm, keyed by the fighter taking it. */
  const [failures, setFailures] = useState<Record<string, string>>({});
  /** The fighter whose Gang Tactic is being picked, and the pick so far. */
  const [tacticsPickerFor, setTacticsPickerFor] = useState<string | null>(null);
  const [tacticsPick, setTacticsPick] = useState<RowState['tacticsCard'] | null>(null);
  /** The vehicle whose Lasting Damage is being picked for the Chop Shop, and the pick so far. */
  const [damagePickerFor, setDamagePickerFor] = useState<string | null>(null);
  const [damagePick, setDamagePick] = useState<string[]>([]);

  const canEdit = userPermissions?.canEdit ?? false;
  const availability = useMemo(
    () =>
      postCycleAvailability({
        editionSlug,
        gangType,
        isCustomGangType,
        subtypeNames: gangSubtypes.map((s) => s.subtype),
      }),
    [editionSlug, gangType, isCustomGangType, gangSubtypes]
  );
  const fighterById = useMemo(() => new Map(fighters.map((f) => [f.id, f])), [fighters]);
  const ownedTacticsCardIds = useMemo(
    () => new Set(tacticsCards.map((card) => card.tactics_cards_id)),
    [tacticsCards]
  );

  const actors = useMemo(
    () =>
      fighters
        .filter((f) => eligiblePostCycleActions(f, availability).length > 0)
        .sort(
          (a, b) =>
            getFighterSubtypeSortRank(a.fighter_subtypes, editionSlug) -
              getFighterSubtypeSortRank(b.fighter_subtypes, editionSlug) ||
            a.fighter_name.localeCompare(b.fighter_name)
        ),
    [fighters, availability, editionSlug]
  );
  const actorIds = useMemo(() => new Set(actors.map((f) => f.id)), [actors]);

  // Dead, retired, captured or enslaved fighters cannot be taken to the Doc.
  const criticallyInjured = useMemo(
    () => fighters.filter((f) => countsTowardRating(f) && hasCriticalInjury(f)),
    [fighters]
  );
  const injuredFighters = useMemo(
    () =>
      fighters.filter((f) => countsTowardRating(f) && removableLastingInjuriesOf(f).length > 0),
    [fighters]
  );

  // A fighter who can no longer act (e.g. sent to Recovery meanwhile) keeps no action.
  const activeRows = useMemo(
    () => new Map(Object.entries(rows).filter(([fighterId]) => actorIds.has(fighterId))),
    [rows, actorIds]
  );

  const connectedVisits = useMemo(
    () =>
      connectedIds.filter((id) => {
        const fighter = fighterById.get(id);
        return fighter !== undefined && canMakeConnectedVisit(fighter);
      }),
    [connectedIds, fighterById]
  );
  const hasOwnAction = (fighterId: string) =>
    activeRows.has(fighterId) || connectedVisits.includes(fighterId);

  /** A fighter picked for Fit Bionics on another row takes no action of their own. */
  const beingFitted = useMemo(
    () =>
      new Set(
        [...activeRows.values()].flatMap((row) =>
          row.action === 'fit_bionics' && row.targetFighterId ? [row.targetFighterId] : []
        )
      ),
    [activeRows]
  );

  /** One validated assignment per pending row, keyed by the fighter taking it. */
  const rowStates = useMemo(() => {
    const states = new Map<
      string,
      { assignment: PostCycleAssignment | null; issues: string[]; cost: number }
    >();
    const patientsTaken = new Set<string>();
    const tacticsTaken = new Set<string>();

    for (const [fighterId, row] of activeRows) {
      const assignment = toAssignment(fighterId, row);
      const issues = assignment
        ? validatePostCycleAssignment(fighters, assignment, availability)
        : [];

      // The server checks one action at a time, so these rules across rows are
      // the panel's: a patient takes no action of their own and sees the Doc once.
      const patientId = assignment && patientOf(assignment);
      if (patientId) {
        const name = fighterById.get(patientId)?.fighter_name ?? 'That fighter';
        if (activeRows.has(patientId) || connectedVisits.includes(patientId)) issues.push(`${name} has an action of their own.`);
        else if (patientsTaken.has(patientId)) issues.push(`${name} is already being taken to the Doc.`);
        patientsTaken.add(patientId);
      }
      // Two fighters developing the same card would add it once.
      if (assignment?.action === 'develop_tactics') {
        if (tacticsTaken.has(assignment.tacticsCardId)) {
          issues.push(`${row.tacticsCard?.name} is already being developed.`);
        }
        tacticsTaken.add(assignment.tacticsCardId);
      }
      states.set(fighterId, {
        assignment,
        issues,
        cost: assignment ? -assignmentCreditsDelta(assignment, fighterById.get(fighterId)!) : 0,
      });
    }
    return states;
  }, [activeRows, connectedVisits, fighters, availability, fighterById]);

  const pendingStates = [...rowStates.values()];
  const totalSpend = pendingStates.reduce((sum, s) => sum + Math.max(s.cost, 0), 0);
  const reputation = gangReputation ?? 0;
  const income = reputationIncome(reputation);
  const incomeTerritories = territories
    .map((territory) => ({
      ...territory,
      income: territoryIncome(territory, { gangType, gangTypeId, parentGangTypeId, isCustomGangType }),
    }))
    .filter((territory) => territory.income);
  const pickedTerritories = incomeTerritories.filter((territory) =>
    collectTerritoryIds.includes(territory.id)
  );
  const collecting = collectReputation || pickedTerritories.length > 0;
  const collected =
    (collectReputation ? income : 0) +
    pickedTerritories.reduce((sum, territory) => sum + territory.income, 0);
  const cannotAfford = totalSpend > gangCredits + collected;
  const readyToApply =
    (pendingStates.length > 0 || connectedVisits.length > 0 || collecting) &&
    pendingStates.every((s) => s.assignment && s.issues.length === 0) &&
    !cannotAfford;

  // Each picked row takes one of its action's slots.
  const takenCounts = useMemo(() => {
    const counts = new Map<PostCycleActionId, number>();
    for (const { action } of activeRows.values()) {
      counts.set(action, (counts.get(action) ?? 0) + 1);
    }
    return counts;
  }, [activeRows]);

  // Every catalog item whose upgrades Enhance Weapon or Suit Evolution could offer, read once.
  const upgradeEquipmentIds = useMemo(() => {
    const ids = new Set<string>();
    if (availability.enhanceWeaponAvailable) ids.add(ENHANCE_WEAPON_EQUIPMENT_ID);
    for (const fighter of fighters) {
      if (canPerformPostCycleAction(fighter, 'suit_evolution', availability)) {
        spyrerItems(fighter).forEach((item) => ids.add(item.equipmentId));
      }
    }
    return [...ids].sort();
  }, [fighters, availability]);

  const { data: upgrades = [] } = useQuery({
    queryKey: ['equipment-upgrades', upgradeEquipmentIds],
    queryFn: () => getEquipmentUpgrades(upgradeEquipmentIds),
    enabled: takenCounts.has('enhance_weapon') || takenCounts.has('suit_evolution'),
    staleTime: Infinity,
  });

  /**
   * Suit Evolution's choices for one pick: clearing the Rig Glitches, or an
   * upgrade an item has not got yet. What the Spyrer's other picks took is left out.
   */
  const evolutionOptions = (fighter: FighterProps, index: number) => {
    const taken = new Set([
      ...(rows[fighter.id]?.evolutions ?? []).filter((_, i) => i !== index),
      // Upgrades the item already has.
      ...Object.values(fighter.effects ?? {})
        .flat()
        .map((effect) => `${effect.fighter_equipment_id}:${effect.fighter_effect_type_id}`),
    ]);
    const options = rigGlitchesOf(fighter).length > 0
      ? [{ value: CLEAR_GLITCHES, label: 'Clear Rig Glitches' }]
      : [];
    for (const item of spyrerItems(fighter)) {
      for (const upgrade of upgrades.filter((u) => u.equipment_id === item.equipmentId)) {
        options.push({ value: `${item.id}:${upgrade.id}`, label: `${item.name} - ${upgrade.effect_name}` });
      }
    }
    return options.filter((option) => !taken.has(option.value));
  };

  const setRow = (fighterId: string, next: Partial<RowState>) =>
    setRows((prev) => {
      const current = prev[fighterId];
      return current ? { ...prev, [fighterId]: { ...current, ...next } } : prev;
    });

  /** Clearing a pick drops it; the picks after it move up. */
  const setEvolution = (fighterId: string, index: number, value: string) => {
    const evolutions = [...(rows[fighterId]?.evolutions ?? [])];
    if (value) evolutions[index] = value;
    else evolutions.splice(index, 1);
    setRow(fighterId, { evolutions });
  };

  const handleActionChange = (fighterId: string, value: string) =>
    setRows((prev) => {
      if (!value) {
        const { [fighterId]: _removed, ...rest } = prev;
        return rest;
      }
      return { ...prev, [fighterId]: { action: value as PostCycleActionId, injuryIds: [] } };
    });

  const unavailableReason = (fighter: FighterProps, actionId: PostCycleActionId) => {
    const { maxFighters } = POST_CYCLE_ACTIONS[actionId];
    if (
      maxFighters !== undefined &&
      (takenCounts.get(actionId) ?? 0) >= maxFighters &&
      rows[fighter.id]?.action !== actionId
    ) {
      return maxFighters === 1 ? 'Already taken' : `All ${maxFighters} taken`;
    }

    switch (actionId) {
      case 'medical_escort':
        return criticallyInjured.some((f) => f.id !== fighter.id)
          ? null
          : 'No Critical Injuries';
      case 'fit_bionics':
        return injuredFighters.some((f) => f.id !== fighter.id) ? null : 'No Lasting Injuries';
      case 'visit_chop_shop':
        return lastingDamagesOf(fighter).length > 0 ? null : 'No Lasting Damage';
      case 'suit_evolution':
        return (fighter.kill_count ?? 0) < SUIT_EVOLUTION_KILL_COST
          ? `Needs ${SUIT_EVOLUTION_KILL_COST} kills`
          : null;
      case 'suit_maintenance':
        return rigGlitchesOf(fighter).length > 0 ? null : 'No Rig Glitches';
      case 'enhance_weapon':
        return fighter.weapons.length > 0 ? null : 'No weapons';
      default:
        return null;
    }
  };

  const openTacticsPicker = (fighterId: string) => {
    setTacticsPick(rows[fighterId]?.tacticsCard ?? null);
    setTacticsPickerFor(fighterId);
  };

  const openDamagePicker = (fighterId: string) => {
    setDamagePick(rows[fighterId]?.damageIds ?? []);
    setDamagePickerFor(fighterId);
  };
  const damagePickerVehicle = damagePickerFor ? fighterById.get(damagePickerFor) : undefined;

  // withInjuries (Fit Bionics) marks fighters in Recovery and lists their removable Lasting Injuries under the name.
  const patientOptions = (performerId: string, candidates: FighterProps[], withInjuries = false) =>
    candidates
      .filter((f) => f.id !== performerId)
      .map((f) => {
        const reason = hasOwnAction(f.id) ? 'has an action' : null;
        return {
          value: f.id,
          label: reason ? (
            <span className="text-muted-foreground">
              {f.fighter_name} - {reason}
            </span>
          ) : withInjuries ? (
            <span className="flex flex-col">
              <span>
                {f.fighter_name}
                {f.recovery ? ' (Recovery)' : ''}
              </span>
              <span className="text-xs text-muted-foreground">
                {effectNames(removableLastingInjuriesOf(f))}
              </span>
            </span>
          ) : (
            f.fighter_name
          ),
          displayValue: f.fighter_name,
          disabled: reason !== null,
        };
      });

  const stabilisedInjury = (injuryRoll: number) =>
    `${resolveInjuryFor(injuryRoll, editionSlug)?.name} (${injuryRoll})`;
  const escortResultLabel = (result: MedicalEscortResult) =>
    result.outcome === 'Stabilised'
      ? `Stabilised: ${stabilisedInjury(result.injuryRoll)}`
      : result.outcome === 'Complications'
        ? 'Complications: the fighter dies'
        : 'Full Recovery';

  /** What a row will do on Confirm, as far as it is known beforehand. */
  const effectOf = (assignment: PostCycleAssignment | null) => {
    if (!assignment) return null;
    if (assignment.action === 'train') return `+${TRAIN_XP} XP`;
    if (assignment.action === 'visit_trading_post') {
      return `+${tradePointsText(tradingPostTradePoints(fighterById.get(assignment.fighterId)!))}`;
    }
    if (assignment.action === 'develop_tactics') return rows[assignment.fighterId]?.tacticsCard?.name ?? null;
    if (assignment.action === 'suit_evolution') {
      return `-${assignment.picks.length * SUIT_EVOLUTION_KILL_COST} Kill Count`;
    }
    const delta = assignmentCreditsDelta(assignment, fighterById.get(assignment.fighterId)!);
    // A Doc discount can make an action free, which is still worth saying.
    const isDocAction = assignment.action === 'medical_escort' || assignment.action === 'fit_bionics';
    const credits =
      delta !== 0 ? `${delta > 0 ? '+' : ''}${delta} credits` : isDocAction ? '0 credits' : null;
    if (assignment.action === 'medical_escort' && assignment.die) {
      return (
        <>
          <span className="block">{credits}</span>
          <span className="block">{formatRollOutcomeLine(assignment.die + (assignment.goodStuff ?? 0), [assignment.die])}</span>
          {/* Stabilised's injury roll: a D66 whose first die is a 5. */}
          {assignment.result.outcome === 'Stabilised' && (
            <span className="block">
              {formatRollOutcomeLine(assignment.result.injuryRoll, [5, assignment.result.injuryRoll - 50])}
            </span>
          )}
        </>
      );
    }
    if (assignment.action === 'visit_chop_shop') {
      const vehicle = fighterById.get(assignment.fighterId);
      const repaired = vehicle
        ? lastingDamagesOf(vehicle).filter((damage) => assignment.damageIds.includes(damage.id))
        : [];
      return (
        <>
          <span className="block">{repaired.map((damage) => damage.effect_name).join(', ')}</span>
          <span className="block">{credits}</span>
        </>
      );
    }
    if (assignment.action === 'suit_maintenance') {
      const spyrer = fighterById.get(assignment.fighterId);
      return (
        <>
          <span className="block">{spyrer && effectNames(rigGlitchesOf(spyrer))}</span>
          <span className="block">{credits}</span>
        </>
      );
    }
    return credits;
  };

  /**
   * Applies every picked action in one server call, in roster order, so each
   * is checked against what the ones before it saved. An applied row is cleared.
   * A failure does not stop the rest; its row keeps its pick and shows why.
   */
  const handleApply = async () => {
    const queue = actors.flatMap((f): PostCycleAssignment[] => {
      const assignment = rowStates.get(f.id)?.assignment;
      return [
        ...(assignment ? [assignment] : []),
        ...(connectedVisits.includes(f.id)
          ? [{ fighterId: f.id, action: 'visit_trading_post', connected: true } as const]
          : []),
      ];
    });
    if (applying || (queue.length === 0 && !collecting)) return;

    setApplying(true);
    setFailures({});
    setIncomeFailure(null);
    const sequence = await applyPostCycleSequence({
      gangId,
      income: collecting
        ? {
            reputation: collectReputation,
            territoryIds: pickedTerritories.map((territory) => territory.id),
          }
        : undefined,
      assignments: queue,
    }).catch(() => null);
    setApplying(false);
    if (!sequence) {
      toast.error('The Post-cycle Sequence may be partly applied. Reload the page before trying again.');
      return;
    }
    let failed = 0;

    if (sequence.income) {
      if (sequence.income.gang) onGangFinancialsUpdate?.(sequence.income.gang);
      if (sequence.income.success) {
        setCollectReputation(false);
        setCollectTerritoryIds([]);
      } else {
        failed++;
        setIncomeFailure(sequence.income.error || 'Collecting income failed.');
      }
    }

    for (const [i, result] of sequence.actions.entries()) {
      const assignment = queue[i];
      const { fighterId } = assignment;

      // skipRatingUpdate: the authoritative rating arrives with the gang below.
      for (const change of result.outcome?.changes ?? []) {
        const current = fighterById.get(change.fighterId);
        if (current) onFighterUpdate?.(applyChange(current, change), true);
      }
      if (result.outcome?.updatedFighter) onFighterUpdate?.(result.outcome.updatedFighter as FighterProps, true);
      if (result.gang) onGangFinancialsUpdate?.(result.gang);
      if (result.outcome?.addedTacticsCard) onTacticsCardAdded?.(result.outcome.addedTacticsCard);

      if (!result.success) {
        failed++;
        setFailures((prev) => ({ ...prev, [fighterId]: result.error || 'The action failed.' }));
      }

      // A partial failure still spent the action, so its row is cleared too.
      if (result.landed && 'connected' in assignment) {
        setConnectedIds((prev) => prev.filter((id) => id !== fighterId));
      } else if (result.landed) {
        setRows((prev) => {
          const { [fighterId]: _done, ...rest } = prev;
          return rest;
        });
      }
    }

    if (failed > 0) {
      const total = queue.length + (collecting ? 1 : 0);
      toast.error(`${failed} of ${total} Post-cycle steps failed. See the marked rows.`);
    } else {
      toast.success('Post-cycle Sequence applied');
    }
  };

  return (
    <div className="mt-8">
      <h3 className="text-xl md:text-2xl font-bold mb-4">
        Post-Cycle Sequence
      </h3>

      <div className="mb-4">
        <h4 className="text-lg font-bold mb-3">
          Collect Income
          {collected > 0 && <span className="text-sm"> (Total: {collected})</span>}
        </h4>
        <div className="flex items-center space-x-2">
          <Checkbox
            id="collect-income"
            checked={collectReputation}
            onCheckedChange={(checked) => setCollectReputation(checked === true)}
            disabled={!canEdit || applying || income === 0}
          />
          <label htmlFor="collect-income" className="text-sm font-medium cursor-pointer">
            {reputation} Reputation
            <span className="ml-2 font-normal text-muted-foreground">
              (+{income} credits)
            </span>
          </label>
        </div>
        {incomeTerritories.map((territory) => (
          <div key={territory.id} className="mt-2 flex items-center space-x-2">
            <Checkbox
              id={`collect-territory-${territory.id}`}
              checked={collectTerritoryIds.includes(territory.id)}
              onCheckedChange={(checked) =>
                setCollectTerritoryIds((prev) =>
                  checked === true
                    ? [...prev, territory.id]
                    : prev.filter((id) => id !== territory.id)
                )
              }
              disabled={!canEdit || applying}
            />
            <label
              htmlFor={`collect-territory-${territory.id}`}
              className="text-sm font-medium cursor-pointer"
            >
              {territory.territory_name}
              <span className="ml-2 font-normal text-muted-foreground">
                (+{territory.income} credits)
              </span>
            </label>
          </div>
        ))}
        {incomeFailure && <p className="mt-1 text-xs text-red-600">{incomeFailure}</p>}
      </div>

      {actors.length > 0 && (
        <>
          <h4 className="text-lg font-bold mb-3">Post-Cycle Actions</h4>
          <div className="rounded-md border">
            <div className="hidden md:grid md:grid-cols-[minmax(0,1fr)_20rem_10rem] gap-4 px-4 py-2 bg-muted border-b rounded-t-md text-sm font-medium">
              <span>Fighter</span>
              <span>Action</span>
              <span>Effect</span>
            </div>
            <ul>
              {actors.map((fighter) => {
                const row = rows[fighter.id];
                const state = rowStates.get(fighter.id);
                const assignment = state?.assignment ?? null;
                const connected = connectedVisits.includes(fighter.id);
                const effect = (
                  <>
                    <span className="block">{effectOf(assignment)}</span>
                    {connected && <span className="block">+{tradePointsText(CONNECTED_TRADE_POINTS)}</span>}
                  </>
                );
                const rowIssues = state?.issues ?? [];
                const target = row?.targetFighterId
                  ? fighterById.get(row.targetFighterId)
                  : undefined;
                // Shown even once the row is cleared, for an action that partly applied.
                const failure = failures[fighter.id];
                // Suit Evolution: a Combobox per pick, plus an empty one while the Kill Count covers another.
                const evolutionCount = row?.evolutions?.length ?? 0;
                const evolutionSlots = Math.max(
                  evolutionCount,
                  Math.min(evolutionCount + 1, Math.floor((fighter.kill_count ?? 0) / SUIT_EVOLUTION_KILL_COST))
                );

                return (
                  <li
                    key={fighter.id}
                    className="border-b last:border-0 px-4 py-3 md:grid md:grid-cols-[minmax(0,1fr)_20rem_10rem] md:gap-4 md:items-start"
                  >
                    <div className="flex items-start justify-between gap-3 mb-2 md:mb-0 md:pt-2 min-w-0">
                      <div className="min-w-0">
                        <div className="flex items-baseline gap-2 min-w-0">
                          <span className="font-medium truncate">{fighter.fighter_name}</span>
                          {tracksXp(fighter.starting_xp, fighter.xp) && (
                            <span className="shrink-0 text-sm text-muted-foreground">
                              ({xpTowardNextTier(editionSlug, fighter.xp)} XP)
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-muted-foreground truncate">
                          {`${fighter.fighter_type} (${formatFighterSubtypeDisplay(
                            fighter.fighter_subtypes,
                            editionSlug
                          )})`}
                        </div>
                      </div>
                      {effect && <span className="md:hidden max-w-[50%] text-right">{effect}</span>}
                    </div>

                    <div className="space-y-2 min-w-0">
                      <Combobox
                        options={eligiblePostCycleActions(fighter, availability).map((option) => {
                          const reason = unavailableReason(fighter, option.id);
                          return {
                            value: option.id,
                            label: (
                              <span className={reason ? 'text-muted-foreground' : undefined}>
                                {option.label} - {reason ?? option.summary}
                              </span>
                            ),
                            displayValue: option.label,
                            disabled: reason !== null && row?.action !== option.id,
                          };
                        })}
                        value={row?.action ?? ''}
                        onValueChange={(value) => handleActionChange(fighter.id, value)}
                        placeholder={beingFitted.has(fighter.id) ? 'Being fitted for bionics' : 'No action'}
                        clearable
                        disabled={!canEdit || applying || beingFitted.has(fighter.id)}
                      />

                      {row?.action === 'medical_escort' && (
                        <Combobox
                          options={patientOptions(fighter.id, criticallyInjured)}
                          value={row.targetFighterId ?? ''}
                          onValueChange={(id) => setRow(fighter.id, { targetFighterId: id || undefined })}
                          placeholder="Critically Injured fighter"
                          noResultsText="No fighter has a Critical Injury"
                          clearable
                          disabled={!canEdit || applying}
                        />
                      )}

                      {row?.action === 'medical_escort' && (
                        <Combobox
                          options={GOOD_STUFF_OPTIONS.map((hint, i) => ({
                            value: String(i + 1),
                            label: <span>Good Stuff +{i + 1} - {(i + 1) * GOOD_STUFF_COST_PER_STEP} credits, {hint}</span>,
                            displayValue: `Good Stuff +${i + 1}`,
                          }))}
                          value={row.goodStuff ? String(row.goodStuff) : ''}
                          // The Good Stuff is bought before the roll, so a change drops the result.
                          onValueChange={(value) =>
                            setRow(fighter.id, {
                              goodStuff: Number(value) || undefined,
                              escortResult: undefined,
                              escortDie: undefined,
                            })
                          }
                          placeholder="No Good Stuff"
                          clearable
                          disabled={!canEdit || applying}
                        />
                      )}

                      {row?.action === 'medical_escort' && (
                        // Stacked on phones, where the button would leave the result no room.
                        <div className="flex flex-col gap-2 md:flex-row md:items-center">
                          <Combobox
                            className="md:flex-1"
                            options={ESCORT_RESULTS.filter((result) =>
                              medicalEscortResultPossible(result, row.goodStuff)
                            ).map((result) => ({
                              value: escortResultKey(result),
                              // A ReactNode label, so the closed picker shows the shorter displayValue.
                              label: <span>{escortResultLabel(result)}</span>,
                              displayValue:
                                result.outcome === 'Stabilised' ? stabilisedInjury(result.injuryRoll) : result.outcome,
                            }))}
                            value={row.escortResult ? escortResultKey(row.escortResult) : ''}
                            onValueChange={(key) =>
                              setRow(fighter.id, {
                                escortResult: ESCORT_RESULTS.find((result) => escortResultKey(result) === key),
                                escortDie: undefined,
                              })
                            }
                            placeholder="Result"
                            clearable
                            disabled={!canEdit || applying}
                          />
                          <DiceRoller
                            items={ESCORT_RESULTS}
                            getRange={escortResultRange}
                            getName={escortResultLabel}
                            inline
                            showResult={false}
                            rollFn={() => rollMedicalEscort(row.goodStuff ?? 0)}
                            buttonText="Roll D6"
                            className="w-full md:w-auto"
                            disabled={!canEdit || applying}
                            onRolled={([rolled]) =>
                              setRow(fighter.id, { escortResult: rolled.item, escortDie: rolled.dice[0] })
                            }
                          />
                        </div>
                      )}

                      {row?.action === 'fit_bionics' && (
                        <>
                          <Combobox
                            options={patientOptions(fighter.id, injuredFighters, true)}
                            value={row.targetFighterId ?? ''}
                            // Switching patient drops the injuries picked for the last one.
                            onValueChange={(id) =>
                              setRow(fighter.id, { targetFighterId: id || undefined, injuryIds: [] })
                            }
                            placeholder="Fighter to fit bionics"
                            noResultsText="No fighter has a removable Lasting Injury"
                            clearable
                            disabled={!canEdit || applying}
                          />
                          {target && (
                            <EffectChecklist
                              effects={removableLastingInjuriesOf(target)}
                              selected={row.injuryIds}
                              costEach={FIT_BIONICS_COST_PER_INJURY}
                              discount={postCycleDiscount(fighter, 'fit_bionics')}
                              onChange={(injuryIds) => setRow(fighter.id, { injuryIds })}
                              disabled={!canEdit || applying}
                              emptyText="No removable Lasting Injuries. A Critical Injury cannot be removed with bionics."
                            />
                          )}
                        </>
                      )}

                      {row?.action === 'visit_chop_shop' && (
                        <Button
                          size="sm"
                          className="w-full"
                          onClick={() => openDamagePicker(fighter.id)}
                          disabled={!canEdit || applying}
                        >
                          Choose Lasting Damage
                        </Button>
                      )}

                      {row?.action === 'enhance_weapon' && (
                        <>
                          <Combobox
                            options={fighter.weapons.map((weapon) => ({
                              value: weapon.fighter_weapon_id,
                              label: weapon.weapon_name,
                            }))}
                            value={row.weaponId ?? ''}
                            onValueChange={(id) => setRow(fighter.id, { weaponId: id || undefined })}
                            placeholder="Weapon to enhance"
                            clearable
                            disabled={!canEdit || applying}
                          />
                          <Combobox
                            options={upgrades
                              .filter((upgrade) => upgrade.equipment_id === ENHANCE_WEAPON_EQUIPMENT_ID)
                              .map((upgrade) => ({ value: upgrade.id, label: upgrade.effect_name }))}
                            value={row.upgradeId ?? ''}
                            onValueChange={(id) => setRow(fighter.id, { upgradeId: id || undefined })}
                            placeholder="Upgrade"
                            clearable
                            disabled={!canEdit || applying}
                          />
                        </>
                      )}

                      {row?.action === 'suit_evolution' &&
                        Array.from({ length: evolutionSlots }, (_, index) => (
                          <Combobox
                            key={index}
                            options={evolutionOptions(fighter, index)}
                            value={row.evolutions?.[index] ?? ''}
                            onValueChange={(value) => setEvolution(fighter.id, index, value)}
                            placeholder={index === 0 ? 'Evolution' : 'Another evolution'}
                            noResultsText="No Rig Glitches or upgrades left"
                            clearable
                            disabled={!canEdit || applying}
                          />
                        ))}

                      {row?.action === 'develop_tactics' && (
                        <Button
                          size="sm"
                          className="w-full"
                          onClick={() => openTacticsPicker(fighter.id)}
                          disabled={!canEdit || applying}
                        >
                          Choose Gang Tactic
                        </Button>
                      )}

                      {canMakeConnectedVisit(fighter) && (
                        <div className="flex items-center space-x-2">
                          <Checkbox
                            id={`connected-${fighter.id}`}
                            checked={connected}
                            onCheckedChange={(checked) =>
                              setConnectedIds((prev) =>
                                checked === true ? [...prev, fighter.id] : prev.filter((id) => id !== fighter.id)
                              )
                            }
                            disabled={!canEdit || applying || beingFitted.has(fighter.id)}
                          />
                          <label htmlFor={`connected-${fighter.id}`} className="text-sm font-medium cursor-pointer">
                            Connected: Visit Trading Post
                          </label>
                        </div>
                      )}

                      {[...rowIssues, ...(failure ? [failure] : [])].map((message) => (
                        <p key={message} className="text-xs text-red-600">
                          {message}
                        </p>
                      ))}
                    </div>

                    <span className="hidden md:block md:pt-2">{effect}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        </>
      )}

      <div className="mt-4 flex flex-col items-end gap-2">
        {cannotAfford && (
          <p className="text-xs text-red-600">
            The gang cannot afford these actions ({totalSpend} credits).
          </p>
        )}
        <Button onClick={handleApply} disabled={!canEdit || applying || !readyToApply}>
          Confirm
        </Button>
      </div>

      {tacticsPickerFor && (
        <Modal
          title="Develop Tactics"
          helper={`Pick the Gang Tactic ${fighterById.get(tacticsPickerFor)?.fighter_name ?? 'this fighter'} develops. It is added when the Post-cycle Actions are applied.`}
          content={
            <TacticsCardPicker
              gangId={gangId}
              ownedCardIds={ownedTacticsCardIds}
              selectedCardIds={new Set(tacticsPick ? [tacticsPick.id] : [])}
              onSelectionChange={(_ids, cards) => setTacticsPick(cards[0] ?? null)}
              single
            />
          }
          onClose={() => setTacticsPickerFor(null)}
          onConfirm={() => {
            if (tacticsPick) {
              setRow(tacticsPickerFor, {
                tacticsCard: { id: tacticsPick.id, name: tacticsPick.name },
              });
            }
          }}
          confirmText="Choose"
          confirmDisabled={!tacticsPick}
          width="lg"
        />
      )}

      {damagePickerVehicle && (
        <Modal
          title="Visit Chop Shop"
          helper={`Pick the Lasting Damage ${damagePickerVehicle.fighter_name} has repaired. It is repaired and paid for when the Post-cycle Actions are applied.`}
          content={
            <EffectChecklist
              effects={lastingDamagesOf(damagePickerVehicle)}
              selected={damagePick}
              costEach={CHOP_SHOP_COST_PER_DAMAGE}
              onChange={setDamagePick}
              disabled={!canEdit}
              emptyText="No Lasting Damage to repair."
            />
          }
          onClose={() => setDamagePickerFor(null)}
          onConfirm={() => setRow(damagePickerVehicle.id, { damageIds: damagePick })}
          confirmText="Choose"
          confirmDisabled={damagePick.length === 0}
        />
      )}
    </div>
  );
}
