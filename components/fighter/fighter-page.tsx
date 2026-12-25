'use client';

import type { GangFighterIndexEntry } from '@/types/gang';
import { FighterSkills, FighterEffect } from "@/types/fighter";
import { FighterDetailsCard } from "@/components/fighter/fighter-details-card";
import { WeaponList } from "@/components/fighter/fighter-equipment-list";
import { VehicleEquipmentList } from "@/components/fighter/vehicle-equipment-list";
import { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import dynamic from 'next/dynamic';
import { toast } from 'sonner';
import { Equipment, FighterLoadout, isBeastWargear } from '@/types/equipment';
import { AdvancementsList } from "@/components/fighter/fighter-advancement-list";
import { PowerBoostsList } from "@/components/fighter/fighter-power-boosts";
import { SkillsList } from "@/components/fighter/fighter-skills-list";
import { InjuriesList } from "@/components/fighter/fighter-injury-list";
import { FighterNotes } from "@/components/fighter/fighter-notes-list";
import { VehicleEquipment } from '@/types/fighter';
import { VEHICLE_EQUIPMENT_CATEGORIES } from '@/utils/vehicleEquipmentCategories';
import { Vehicle } from '@/types/fighter';
import { VehicleDamagesList } from "@/components/fighter/vehicle-lasting-damages";
import { UserPermissions } from '@/types/user-permissions';
import { FighterActions } from "@/components/fighter/fighter-actions";
import { Combobox } from "@/components/ui/combobox";
import { IoSkull } from "react-icons/io5";
import { MdChair } from "react-icons/md";
import { GiCrossedChains } from "react-icons/gi";
import { TbMeatOff, TbArrowBigUpFilled } from "react-icons/tb";
import { FaMedkit } from "react-icons/fa";
import { GiHandcuffs } from "react-icons/gi";
import { applyWeaponModifiers } from '@/utils/effect-modifiers';
import { sortFightersByPositioning } from '@/utils/fighter-positioning';
import { hasCumulativeXp, hasSpyrerPowerBoosts } from '@/types/edition';
import { openAdvancementsFor, xpTowardNextTier } from '@/utils/advancementRanks';
import { hasN26ProspectPromotionOccurred } from '@/utils/keepTypePromotionN26';

// Loads its code on first open, not with the page. ssr: false also gives it
// its own Suspense boundary, so the page keeps updating while the code loads.
const ItemModal = dynamic(() => import('@/components/equipment/equipment'), { ssr: false });
const EditFighterModal = dynamic(
  () => import('@/components/fighter/edit-fighter/fighter-edit-modal').then((mod) => mod.EditFighterModal),
  { ssr: false }
);
const FighterXpModal = dynamic(
  () => import('@/components/fighter/fighter-xp-modal').then((mod) => mod.FighterXpModal),
  { ssr: false }
);

interface FighterPageProps {
  initialFighterData: any;
  initialGangFighters: GangFighterIndexEntry[];
  userPermissions: UserPermissions;
  fighterId: string;
}

interface Fighter {
  id: string;
  fighter_name: string;
  fighter_type: {
    fighter_type: string;
    fighter_type_id: string;
    /** Catalog subtypes for the fighter's type row (keep-type promotion undo). */
    fighter_subtypes?: string[];
    gang_type_id?: string | null;
    custom_gang_type_id?: string | null;
  };
  fighter_specialisation?: {
    fighter_specialisation: string;
    fighter_specialisation_id: string;
  };
  fighter_variant?: string | null;
  fighter_subtypes: string[];
  promoted_from_prospect?: boolean;
  alliance_crew_name?: string;
  label?: string;
  credits: number;
  movement: number;
  weapon_skill: number;
  ballistic_skill: number;
  strength: number;
  toughness: number;
  wounds: number;
  initiative: number;
  attacks: number;
  leadership: number;
  cool: number;
  willpower: number;
  intelligence: number;
  save?: number | null;
  edition_slug?: string | null;
  xp: number;
  /** null means N/A: this fighter's type cannot gain XP. */
  starting_xp?: number | null;
  total_xp: number;
  killed?: boolean;
  retired?: boolean;
  enslaved?: boolean;
  starved?: boolean;
  recovery?: boolean;
  captured?: boolean;
  free_skill?: boolean;
  kills: number;
  kill_count?: number;
  advancements?: {
    characteristics: Record<string, any>;
    skills: Record<string, any>;
  };
  note?: string;
  note_backstory?: string;
  special_rules?: string[];
  cost_adjustment?: number;
  injury_advances?: number;
  skills?: FighterSkills;
  effects: {
    injuries: FighterEffect[];
    advancements: FighterEffect[];
    bionics: FighterEffect[];
    cyberteknika: FighterEffect[];
    'gene-smithing': FighterEffect[];
    'rig-glitches': FighterEffect[];
    'power-boosts': FighterEffect[];
    augmentations: FighterEffect[];
    equipment: FighterEffect[];
    user: FighterEffect[];
    skills: FighterEffect[];
  };
  vehicles?: Vehicle[];
  gang_id?: string;
  gang_type_id?: string;
  campaigns?: any[];
  weapons?: any[];
  wargear?: any[];
  owner_name?: string; // Name of the fighter who owns this fighter (for exotic beasts)
  stash_value?: number; // Set for a card kept in the stash by its item: its gear and effects
  owner_status?: string | null;
  captured_by_gang_name?: string;
  captured_by_gang_id?: string | null;
  image_url?: string;
  base_credits?: number;
  base_copy_cost?: number;
  is_spyrer?: boolean;
  is_vehicle?: boolean;
  selected_archetype_id?: string | null;
  selected_archetype?: {
    id: string;
    name: string;
  } | null;
}

interface Gang {
  id: string;
  user_id?: string;
  name?: string;
  credits: number;
  reputation?: number;
  trade_points?: number;
  edition_slug?: string | null;
  positioning?: Record<number, string>;
  gang_type?: string | null;
  gang_type_id?: string | null;
  custom_gang_type_id?: string | null;
  venator_ranks_incomplete?: boolean;
  gang_affiliation_id?: string | null;
  gang_affiliation_name?: string;
  rating?: number;
  wealth?: number;
}

interface FighterPageState {
  fighter: Fighter | null;
  equipment: Equipment[];
  vehicleEquipment: VehicleEquipment[];
  gang: Gang | null;
  gangFighters: GangFighterIndexEntry[];
  loadouts: FighterLoadout[];
  activeLoadoutId: string | null;
}

interface UIState {
  isLoading: boolean;
  error: string | null;
  modals: {
    addXp: boolean;
    advancement: boolean;
    editFighter: boolean;
    addWeapon: boolean;
    addVehicleEquipment: boolean;
  };
}

/**
 * An exotic beast's card costs nothing (its cost rolls into its owner), nor does a
 * card kept in the stash by its item (the Trazior Pattern Sentry Gun: stash value).
 */
const cardCostsNothing = (fighter: Fighter | null | undefined): boolean =>
  !!fighter?.owner_name || fighter?.stash_value !== undefined;

// Helper function to transform fighter data
const transformFighterData = (fighterData: any, gangFighters: any[]): FighterPageState => {
  // Transform skills
  const transformedSkills: FighterSkills = {};
  if (Array.isArray(fighterData.fighter.skills)) {
    fighterData.fighter.skills.forEach((skill: any) => {
      if (skill.name) {
        transformedSkills[skill.name] = {
          id: skill.id,
          credits_increase: skill.credits_increase,
          xp_cost: skill.xp_cost,
          is_advance: skill.is_advance,
          acquired_at: skill.acquired_at,
          fighter_injury_id: skill.fighter_injury_id
        };
      }
    });
  } else if (typeof fighterData.fighter.skills === 'object' && fighterData.fighter.skills !== null) {
    Object.assign(transformedSkills, fighterData.fighter.skills);
  }

  // Transform equipment
  const transformedEquipment = (fighterData.equipment || []).map((item: any) => {
    const equipmentBeastCost = item.beast_equipment_cost || 0;
    const advancementsBeastCost = item.beast_advancements_cost || 0;
    const isBeastEquipment = isBeastWargear(item.equipment_category);
    const totalCost = item.purchase_cost + equipmentBeastCost + advancementsBeastCost;
    return {
      fighter_equipment_id: item.fighter_equipment_id,
      equipment_id: item.equipment_id,
      equipment_name: item.is_master_crafted && item.equipment_type === 'weapon'
        ? `${item.equipment_name} (Master-crafted)`
        : item.equipment_name,
      equipment_type: item.equipment_type,
      equipment_category: item.equipment_category,
      cost: totalCost,
      base_cost: item.original_cost,
      weapon_profiles: item.weapon_profiles,
      core_equipment: item.core_equipment,
      is_master_crafted: item.is_master_crafted,
      is_editable: item.is_editable || false,
      target_equipment_id: item.target_equipment_id,
      effect_names: item.effect_names,
      loadout_ids: item.loadout_ids,
      is_consumable: item.is_consumable,
      cost_resource_name: item.cost_resource?.name ?? null,
      cost_resource_amount: item.cost_resource?.amount ?? null,
      fighter_skill_id: item.fighter_skill_id ?? null,
      granted_by_equipment_id: item.granted_by_equipment_id ?? null,
      granted_by_skill_name: item.granted_by_skill_name,
      sort_order: item.sort_order,
      beast_cost_breakdown: isBeastEquipment ? {
        base: item.purchase_cost,
        advancements: advancementsBeastCost,
        equipment: equipmentBeastCost,
        total: totalCost,
      } : undefined
    };
  });

  // N23-only: a vehicle that is itself the fighter already has its gear in transformedEquipment
  const transformedVehicleEquipment = (fighterData.fighter?.vehicles?.[0]?.equipment || []).map((item: any) => ({
    fighter_equipment_id: item.fighter_equipment_id || item.vehicle_weapon_id || item.id,
    equipment_id: item.equipment_id,
    equipment_name: item.is_master_crafted && item.equipment_type === 'weapon'
      ? `${item.equipment_name} (Master-crafted)`
      : item.equipment_name,
    equipment_type: item.equipment_type,
    cost: item.purchase_cost,
    base_cost: item.original_cost,
    core_equipment: false,
    vehicle_id: fighterData.fighter?.vehicles?.[0]?.id,
    vehicle_equipment_id: item.vehicle_weapon_id || item.id,
    weapon_profiles: item.weapon_profiles,
    is_consumable: item.is_consumable,
    cost_resource_name: item.cost_resource?.name ?? null,
    cost_resource_amount: item.cost_resource?.amount ?? null,
    sort_order: item.sort_order
  }));

  // Preserve all effects from server, with defaults for required categories
  const effects = {
    // Preserve all categories from server (including any custom/non-standard categories)
    ...fighterData.fighter.effects,
    // Ensure required categories have defaults
    injuries: fighterData.fighter.effects?.injuries || [],
    advancements: fighterData.fighter.effects?.advancements || [],
    bionics: fighterData.fighter.effects?.bionics || [],
    cyberteknika: fighterData.fighter.effects?.cyberteknika || [],
    'gene-smithing': fighterData.fighter.effects?.['gene-smithing'] || [],
    'rig-glitches': fighterData.fighter.effects?.['rig-glitches'] || [],
    'power-boosts': fighterData.fighter.effects?.['power-boosts'] || [],
    augmentations: fighterData.fighter.effects?.augmentations || [],
    equipment: fighterData.fighter.effects?.equipment || [],
    user: fighterData.fighter.effects?.user || [],
    skills: fighterData.fighter.effects?.skills || []
  };

  // Calculate all addon costs
  const effectsCost = Object.values(effects)
    .flat()
    .reduce((sum: number, effect: any) => sum + ((effect.type_specific_data?.credits_increase as number) || 0), 0);

  const equipmentCost = (fighterData.equipment || [])
    .reduce((sum: number, item: any) => sum + (item.purchase_cost || 0), 0);

  const vehicleCost = (fighterData.fighter?.vehicles || []).reduce((sum: number, vehicle: any) => {
    let vehicleTotal = vehicle.cost || 0;
    if (vehicle.equipment) {
      vehicleTotal += vehicle.equipment.reduce((equipSum: number, eq: any) =>
        equipSum + (eq.purchase_cost || 0), 0);
    }
    if (vehicle.effects) {
      vehicleTotal += Object.values(vehicle.effects)
        .flat()
        .reduce((effectSum: number, effect: any) =>
          effectSum + ((effect.type_specific_data?.credits_increase as number) || 0), 0);
    }
    return sum + vehicleTotal;
  }, 0);

  const skillsCost = Object.values(transformedSkills)
    .reduce((sum: number, skill: any) => sum + (skill.credits_increase || 0), 0);

  // Base cost is total cost minus all addons
  const baseCost = (fighterData.fighter.credits || 0)
    - effectsCost
    - equipmentCost
    - vehicleCost
    - skillsCost
    - (fighterData.fighter.cost_adjustment || 0);

  // Base copy cost = total minus things NOT copied in base mode (vehicles, skills, experienced-only effects)
  const experiencedOnlyEffectsCost = Object.values(effects)
    .flat()
    .filter((e: any) => {
      const cat = e.fighter_effect_type?.fighter_effect_category?.category_name;
      return cat === 'injuries' || cat === 'advancements' || cat === 'power-boosts';
    })
    .reduce((sum: number, e: any) =>
      sum + ((e.type_specific_data?.credits_increase as number) || 0), 0);

  const baseCopyCost = (fighterData.fighter.credits || 0)
    - vehicleCost - skillsCost - experiencedOnlyEffectsCost;

  return {
    fighter: {
      ...fighterData.fighter,
      fighter_subtypes: fighterData.fighter.fighter_subtypes || [],
      fighter_type: {
        fighter_type: fighterData.fighter.fighter_type.fighter_type,
        fighter_type_id: fighterData.fighter.fighter_type.fighter_type_id,
        fighter_subtypes: Array.isArray(fighterData.fighter.fighter_type.fighter_subtypes)
          ? fighterData.fighter.fighter_type.fighter_subtypes
          : [],
        gang_type_id: fighterData.fighter.fighter_type.gang_type_id ?? null,
        custom_gang_type_id: fighterData.fighter.fighter_type.custom_gang_type_id ?? null,
      },
      fighter_specialisation: fighterData.fighter.fighter_specialisation ? {
        fighter_specialisation: fighterData.fighter.fighter_specialisation.fighter_specialisation,
        fighter_specialisation_id: fighterData.fighter.fighter_specialisation.id
      } : undefined,
      base_credits: baseCost,
      base_copy_cost: baseCopyCost,
      gang_id: fighterData.gang.id,
      gang_type_id: fighterData.gang.gang_type_id,
      skills: transformedSkills,
      effects: effects
    },
    equipment: transformedEquipment,
    vehicleEquipment: transformedVehicleEquipment,
    gang: {
      id: fighterData.gang.id,
      user_id: fighterData.gang.user_id,
      name: fighterData.gang.name,
      credits: fighterData.gang.credits,
      reputation: fighterData.gang.reputation,
      trade_points: fighterData.gang.trade_points,
      edition_slug: fighterData.gang.edition_slug,
      gang_type: fighterData.gang.gang_type,
      gang_type_id: fighterData.gang.gang_type_id,
      custom_gang_type_id: fighterData.gang.custom_gang_type_id,
      venator_ranks_incomplete: fighterData.gang.venator_ranks_incomplete,
      gang_affiliation_id: fighterData.gang.gang_affiliation_id,
      gang_affiliation_name: fighterData.gang.gang_affiliation_name,
      positioning: fighterData.gang.positioning
    },
    gangFighters: gangFighters,
    loadouts: fighterData.loadouts || [],
    activeLoadoutId: fighterData.fighter?.active_loadout_id || null
  };
};

// The lists send back a copy taken before their save, so an order dragged meanwhile is kept
const keepShownOrder = <T extends Equipment>(updated: T[], shown: T[]): T[] => {
  const shownById = new Map(shown.map(item => [item.fighter_equipment_id, item]));
  return updated.map(item => {
    const shownItem = shownById.get(item.fighter_equipment_id);
    return shownItem ? { ...item, sort_order: shownItem.sort_order } : item;
  });
};

export default function FighterPage({
  initialFighterData,
  initialGangFighters,
  userPermissions,
  fighterId
}: FighterPageProps) {
  // Transform initial data and set up state
  const [fighterData, setFighterData] = useState<FighterPageState>(() =>
    transformFighterData(initialFighterData, initialGangFighters)
  );

  const [uiState, setUiState] = useState<UIState>({
    isLoading: false,
    error: null,
    modals: {
      addXp: false,
      advancement: false,
      editFighter: false,
      addWeapon: false,
      addVehicleEquipment: false
    }
  });

  const router = useRouter();

  const purchaseHandlerRef = useRef<((payload: { params: any; item: Equipment }) => void) | null>(null);
  const vehiclePurchaseHandlerRef = useRef<((payload: { params: any; item: any }) => void) | null>(null);

  // Sync local state with props when they change
  const [prevInitialFighterData, setPrevInitialFighterData] = useState(initialFighterData);
  const [prevInitialGangFighters, setPrevInitialGangFighters] = useState(initialGangFighters);
  if (initialFighterData !== prevInitialFighterData || initialGangFighters !== prevInitialGangFighters) {
    setPrevInitialFighterData(initialFighterData);
    setPrevInitialGangFighters(initialGangFighters);
    setFighterData(transformFighterData(initialFighterData, initialGangFighters));
  }

  // Add conditional rendering based on permissions
  const canShowEditButtons = userPermissions.canEdit;

  // Helper function to convert Fighter to FighterProps for EditFighterModal
  const convertToFighterProps = (fighter: Fighter): any => {
    return {
      ...fighter,
      base_stats: {
        movement: fighter.movement,
        weapon_skill: fighter.weapon_skill,
        ballistic_skill: fighter.ballistic_skill,
        strength: fighter.strength,
        toughness: fighter.toughness,
        wounds: fighter.wounds,
        initiative: fighter.initiative,
        attacks: fighter.attacks,
        leadership: fighter.leadership,
        cool: fighter.cool,
        willpower: fighter.willpower,
        intelligence: fighter.intelligence,
      },
      current_stats: {
        movement: fighter.movement,
        weapon_skill: fighter.weapon_skill,
        ballistic_skill: fighter.ballistic_skill,
        strength: fighter.strength,
        toughness: fighter.toughness,
        wounds: fighter.wounds,
        initiative: fighter.initiative,
        attacks: fighter.attacks,
        leadership: fighter.leadership,
        cool: fighter.cool,
        willpower: fighter.willpower,
        intelligence: fighter.intelligence,
      },
      total_xp: fighter.total_xp,
      weapons: [],
      wargear: [],
      advancements: {
        characteristics: {},
        skills: {}
      }
    };
  };

  const handleEquipmentUpdate = useCallback((updatedEquipment: Equipment[], newFighterCredits: number, newGangCredits: number, deletedEffects: any[] = []) => {
    setFighterData(prev => {
      let updatedEffects = prev.fighter?.effects;

      // Remove deleted effects from fighter effects using server-provided deletedEffects data
      if (deletedEffects.length > 0 && updatedEffects) {
        updatedEffects = { ...updatedEffects };

        // Remove deleted effects from each category
        Object.keys(updatedEffects).forEach(categoryKey => {
          const categoryEffects = (updatedEffects as any)[categoryKey];
          if (Array.isArray(categoryEffects)) {
            (updatedEffects as any)[categoryKey] = categoryEffects.filter(
              (effect: any) => !deletedEffects.some((deletedEffect: any) => deletedEffect.id === effect.id)
            );
          }
        });
      }

      const costsNothing = cardCostsNothing(prev.fighter);
      return {
        ...prev,
        equipment: keepShownOrder(updatedEquipment, prev.equipment),
        fighter: prev.fighter ? {
          ...prev.fighter,
          credits: costsNothing ? prev.fighter.credits : newFighterCredits,
          effects: updatedEffects || prev.fighter.effects
        } : null,
        gang: prev.gang ? { ...prev.gang, credits: newGangCredits } : null
      };
    });
  }, []);

  const handleGangTradePointsUpdate = useCallback((newTradePoints: number) => {
    setFighterData(prev => ({
      ...prev,
      gang: prev.gang ? { ...prev.gang, trade_points: newTradePoints } : null
    }));
  }, []);

  const handleEquipmentBought = useCallback((
    newFighterCredits: number,
    newGangCredits: number,
    boughtEquipment: Equipment,
    isVehicleEquipment = false
  ) => {
    setFighterData(prev => {
      if (!prev.fighter) return prev;

      let updatedVehicles = prev.fighter.vehicles;
      if (isVehicleEquipment && updatedVehicles?.[0]) {
        const vehicle = updatedVehicles[0];

        updatedVehicles = [{
          ...vehicle,
          equipment: [...(vehicle.equipment || []), {
            fighter_equipment_id: boughtEquipment.fighter_equipment_id || boughtEquipment.equipment_id,
            equipment_id: boughtEquipment.equipment_id,
            equipment_name: boughtEquipment.equipment_name,
            equipment_type: boughtEquipment.equipment_type,
            cost: boughtEquipment.cost,
            base_cost: boughtEquipment.cost,
            weapon_profiles: boughtEquipment.weapon_profiles || undefined
          }]
        }];
      }

      const costsNothing = cardCostsNothing(prev.fighter);
      return {
        ...prev,
        fighter: {
          ...prev.fighter,
          credits: costsNothing ? prev.fighter.credits : newFighterCredits,
          vehicles: updatedVehicles
        },
        gang: prev.gang ? { ...prev.gang, credits: newGangCredits } : null,
        vehicleEquipment: isVehicleEquipment ? [
          ...prev.vehicleEquipment,
          {
            ...boughtEquipment,
            vehicle_id: prev.fighter.vehicles?.[0]?.id || '',
            vehicle_equipment_id: boughtEquipment.fighter_equipment_id || ''
          } as VehicleEquipment
        ] : prev.vehicleEquipment,
        equipment: !isVehicleEquipment ? [...prev.equipment, boughtEquipment] : prev.equipment
      };
    });
    // Avoid page-wide refresh; keep optimistic update
  }, []);

  // Gang fighters are already provided in initialGangFighters, no need to fetch them again

  const handleNameUpdate = useCallback((newName: string) => {
    setFighterData(prev => ({
      ...prev,
      fighter: prev.fighter ? { ...prev.fighter, fighter_name: newName } : null
    }));
  }, []);

  const handleXpUpdated = useCallback((newXp: number, newTotalXp: number, newKills: number, newKillCount?: number) => {
    setFighterData(prev => ({
      ...prev,
      fighter: prev.fighter ? {
        ...prev.fighter,
        xp: newXp,
        total_xp: newTotalXp,
        kills: newKills, // Use absolute kills value from modal
        kill_count: newKillCount !== undefined ? newKillCount : prev.fighter.kill_count
      } : null,
      // Update gang fighters list for dropdown
      gangFighters: prev.gangFighters.map(fighter =>
        fighter.id === fighterId
          ? { ...fighter, xp: newXp }
          : fighter
      )
    }));
  }, [fighterId]);

  const handleModalToggle = (modalName: keyof UIState['modals'], value: boolean) => {
    setUiState(prev => ({
      ...prev,
      modals: {
        ...prev.modals,
        [modalName]: value
      }
    }));
  };

  if (uiState.isLoading) return (
    <main className="flex min-h-screen flex-col items-center">
      <div className="w-full space-y-4">
        <div className="bg-card shadow-md rounded-lg p-6">
          Loading...
        </div>
      </div>
    </main>
  );

  if (uiState.error || !fighterData.fighter || !fighterData.gang) return (
    <main className="flex min-h-screen flex-col items-center">
      <div className="w-full space-y-4">
        <div className="bg-card shadow-md rounded-lg p-6">
          Error: {uiState.error || 'Data not found'}
        </div>
      </div>
    </main>
  );

  const vehicle = fighterData.fighter?.vehicles?.[0];
  const isVehicle = fighterData.fighter.is_vehicle ?? false;
  const editionSlug = fighterData.gang.edition_slug ?? fighterData.fighter.edition_slug ?? null;

  // Where this vehicle's lasting damage lives: an attached `vehicles` row (N23), else the
  // fighter itself (N26). A real row always wins — the two only coexist as bad data.
  const vehicleView: { vehicleId: string | null; effects: Record<string, FighterEffect[]> } | null = vehicle
    ? { vehicleId: vehicle.id, effects: vehicle.effects ?? {} }
    : isVehicle
      ? { vehicleId: null, effects: fighterData.fighter.effects }
      : null;

  // Prepare options for Combobox
  const isCumulativeXp = hasCumulativeXp(editionSlug);
  const fighterOptions = sortFightersByPositioning(
    fighterData.gangFighters,
    fighterData.gang?.positioning
  )
    .map((f) => {
      const statusIcons = [];
      if (f.killed) statusIcons.push(<IoSkull className="text-gray-400 w-4 h-4" key="killed" />);
      if (f.retired) statusIcons.push(<MdChair className="text-muted-foreground w-4 h-4" key="retired" />);
      if (f.enslaved) statusIcons.push(<GiCrossedChains className="text-sky-200 w-4 h-4" key="enslaved" />);
      if (f.starved) statusIcons.push(<TbMeatOff className="text-red-500 w-4 h-4" key="starved" />);
      if (f.recovery) statusIcons.push(<FaMedkit className="text-blue-500 w-4 h-4" key="recovery" />);
      if (f.captured) statusIcons.push(<GiHandcuffs className="text-red-600 w-4 h-4" key="captured" />);

      const baseText = `${f.fighter_name} - ${f.fighter_type}`;
      const currentXp = f.xp ?? 0;
      const openAdvancements = isCumulativeXp
        ? openAdvancementsFor(
            editionSlug,
            f.starting_xp ?? null,
            currentXp,
            f.advancements_taken ?? 0,
            {
              prospectPromotionConsumed: hasN26ProspectPromotionOccurred(
                editionSlug,
                f.promoted_from_prospect,
              ),
            },
          )
        : 0;
      const showAdvancementIcon = isCumulativeXp && openAdvancements > 0;
      const xpSuffix = (() => {
        if (f.xp === undefined || f.xp === null) return '';
        if (isCumulativeXp) {
          return ` (${xpTowardNextTier(editionSlug, currentXp)} XP)`;
        }
        return ` (${currentXp} XP)`;
      })();
      const displayText = `${baseText}${xpSuffix}`;

      return {
        value: f.id,
        displayValue: displayText,
        label: (
          <span className="flex items-center gap-1 min-w-0">
            <span className="truncate">
              {baseText}
              {xpSuffix && (
                <span className="text-neutral-500">{xpSuffix}</span>
              )}
            </span>
            {showAdvancementIcon && (
              <TbArrowBigUpFilled
                className="h-4 w-4 shrink-0 text-neutral-500"
                aria-label="Advancement available"
              />
            )}
            {statusIcons.length > 0 && <span className="flex items-center gap-0.5 shrink-0">{statusIcons}</span>}
          </span>
        )
      };
    });

  const campaigns = fighterData.fighter?.campaigns || [];
  const campaignProps = campaigns.length > 0 ? {
    campaignTradingPostIds: campaigns.find((c: any) => c.trading_posts !== undefined)?.trading_posts || [],
    campaignTradingPostNames: campaigns.find((c: any) => c.trading_posts !== undefined)?.trading_post_names || [],
    campaignCustomTradingPostIds: campaigns.find((c: any) => c.custom_trading_posts !== undefined)?.custom_trading_posts || [],
    campaignCustomTradingPostNames: campaigns.find((c: any) => c.custom_trading_posts !== undefined)?.custom_trading_post_names || [],
    campaignGangId: campaigns[0]?.campaign_gang_id as string | undefined,
    gangCampaignResources: campaigns[0]?.resources,
  } : {};

  return (
    <main className="flex min-h-screen flex-col items-center">
      <div className="w-full space-y-4">
        <div className="bg-card shadow-md rounded-lg p-4">
          <div className="mb-4">
            <Combobox
              options={fighterOptions}
              value={fighterId}
              onValueChange={(value) => router.push(`/fighter/${value}`)}
              placeholder="Select a fighter..."
              className="w-full"
              showLabelWhenClosed
            />
          </div>

          <FighterDetailsCard
            id={fighterData.fighter?.id || ''}
            name={fighterData.fighter?.fighter_name || ''}
            type={fighterData.fighter?.fighter_type?.fighter_type || ''}
            specialisation={fighterData.fighter?.fighter_specialisation}
            fighter_variant={fighterData.fighter?.fighter_variant}
            label={fighterData.fighter?.label}
            alliance_crew_name={fighterData.fighter?.alliance_crew_name || ''}
            credits={fighterData.fighter?.credits || 0}
            movement={fighterData.fighter?.movement || 0}
            weapon_skill={fighterData.fighter?.weapon_skill || 0}
            ballistic_skill={fighterData.fighter?.ballistic_skill || 0}
            strength={fighterData.fighter?.strength || 0}
            toughness={fighterData.fighter?.toughness || 0}
            wounds={fighterData.fighter?.wounds || 0}
            initiative={fighterData.fighter?.initiative || 0}
            attacks={fighterData.fighter?.attacks || 0}
            leadership={fighterData.fighter?.leadership || 0}
            cool={fighterData.fighter?.cool || 0}
            willpower={fighterData.fighter?.willpower || 0}
            intelligence={fighterData.fighter?.intelligence || 0}
            save={fighterData.fighter?.save ?? null}
            edition_slug={editionSlug}
            xp={fighterData.fighter?.xp || 0}
            starting_xp={fighterData.fighter?.starting_xp ?? null}
            total_xp={fighterData.fighter?.total_xp || 0}
            advancements={fighterData.fighter?.advancements || { characteristics: {}, skills: {} }}
            skills={fighterData.fighter?.skills || {}}
            onNameUpdate={handleNameUpdate}
            onAddXp={() => handleModalToggle('addXp', true)}
            onEdit={canShowEditButtons ? () => handleModalToggle('editFighter', true) : undefined}
            killed={fighterData.fighter?.killed}
            retired={fighterData.fighter?.retired}
            enslaved={fighterData.fighter?.enslaved}
            starved={fighterData.fighter?.starved}
            recovery={fighterData.fighter?.recovery}
            captured={fighterData.fighter?.captured}
            fighter_subtypes={fighterData.fighter?.fighter_subtypes || []}
            kills={fighterData.fighter?.kills || 0}
            kill_count={fighterData.fighter?.kill_count}
            is_spyrer={fighterData.fighter?.is_spyrer}
            is_vehicle={fighterData.fighter?.is_vehicle}
            effects={fighterData.fighter.effects || {
              injuries: [],
              advancements: [],
              bionics: [],
              cyberteknika: [],
              'gene-smithing': [],
              'rig-glitches': [],
              augmentations: [],
              equipment: [],
              user: [],
              skills: []
            }}
            vehicles={fighterData.fighter?.vehicles}
            gangId={fighterData.gang?.id}
            campaignId={fighterData.fighter?.campaigns?.[0]?.campaign_id}
            vehicleEquipment={fighterData.vehicleEquipment}
            userPermissions={userPermissions}
            owner_name={fighterData.fighter?.owner_name}
            owner_status={fighterData.fighter?.owner_status}
            captured_by_gang_name={fighterData.fighter?.captured_by_gang_name}
            captured_by_gang_id={fighterData.fighter?.captured_by_gang_id ?? null}
            fighter_gang_legacy={(fighterData as any)?.fighter?.fighter_gang_legacy}
            image_url={fighterData.fighter?.image_url}
            selected_archetype={(fighterData as any)?.fighter?.selected_archetype}
          />

          {/* N23 only: hardpoints and Body/Drive/Engine slots exist only on a `vehicles` row */}
          {vehicleView?.vehicleId && (
            <VehicleEquipmentList
              editionSlug={editionSlug}
              fighterId={fighterId}
              gangId={fighterData.gang?.id || ''}
              gangCredits={fighterData.gang?.credits || 0}
              fighterCredits={fighterData.fighter?.credits || 0}
              onEquipmentUpdate={(updatedEquipment, newFighterCredits, newGangCredits, deletedEffects = []) => {
                setFighterData(prev => {
                  if (!prev.fighter) return prev;

                  const withoutDeleted = <T extends Record<string, any[]>>(categories: T): T => {
                    const remaining: Record<string, any[]> = { ...categories };
                    Object.keys(remaining).forEach(categoryKey => {
                      remaining[categoryKey] = remaining[categoryKey].filter(
                        (effect: any) => !deletedEffects.some((deletedEffect: any) => deletedEffect.id === effect.id)
                      );
                    });
                    return remaining as T;
                  };

                  // This list only renders for a `vehicles` row, so its effects live there
                  let updatedVehicles = prev.fighter.vehicles;
                  if (deletedEffects.length > 0 && updatedVehicles?.[0]) {
                    updatedVehicles = [{
                      ...updatedVehicles[0],
                      effects: withoutDeleted(updatedVehicles[0].effects ?? {})
                    }];
                  }

                  return {
                    ...prev,
                    vehicleEquipment: keepShownOrder(updatedEquipment, prev.vehicleEquipment),
                    fighter: {
                      ...prev.fighter,
                      credits: newFighterCredits,
                      vehicles: updatedVehicles
                    },
                    gang: prev.gang ? { ...prev.gang, credits: newGangCredits } : null
                  };
                });
              }}
              onEquipmentReorder={(reorder) => setFighterData(prev => ({ ...prev, vehicleEquipment: reorder(prev.vehicleEquipment) }))}
              equipment={fighterData.vehicleEquipment}
              onAddEquipment={() => handleModalToggle('addVehicleEquipment', true)}
              userPermissions={userPermissions}
              vehicleEffects={vehicleView.effects}
              vehicleId={vehicleView.vehicleId}
              onRegisterPurchase={(fn) => { vehiclePurchaseHandlerRef.current = fn; }}
            />
          )}

          {/* Every fighter's own equipment, a vehicle-fighter included */}
          <WeaponList
              editionSlug={editionSlug}
              fighterId={fighterId}
              gangId={fighterData.gang?.id || ''}
              gangCredits={fighterData.gang?.credits || 0}
              fighterCredits={fighterData.fighter?.credits || 0}
              onEquipmentUpdate={handleEquipmentUpdate}
              onEquipmentReorder={(reorder) => setFighterData(prev => ({ ...prev, equipment: reorder(prev.equipment) }))}
              equipment={fighterData.equipment}
              onAddEquipment={() => handleModalToggle('addWeapon', true)}
              userPermissions={userPermissions}
              onRegisterPurchase={(fn) => { purchaseHandlerRef.current = fn; }}
              onGangTradePointsUpdate={handleGangTradePointsUpdate}
              fighterEffects={fighterData.fighter?.effects || {}}
              onEffectsUpdate={(updatedEffects) => {
                setFighterData(prev => ({
                  ...prev,
                  fighter: prev.fighter ? {
                    ...prev.fighter,
                    effects: {
                      ...prev.fighter.effects,
                      ...updatedEffects
                    }
                  } : null
                }));
              }}
              loadouts={fighterData.loadouts}
              activeLoadoutId={fighterData.activeLoadoutId}
              onLoadoutsUpdate={(updatedLoadouts, newActiveLoadoutId) => {
                setFighterData(prev => ({
                  ...prev,
                  loadouts: updatedLoadouts,
                  activeLoadoutId: newActiveLoadoutId
                }));
              }}
            />

          <SkillsList
            skills={fighterData.fighter?.skills || {}}
            fighterId={fighterData.fighter?.id || ''}
            fighterXp={fighterData.fighter?.xp || 0}
            free_skill={fighterData.fighter?.free_skill}
            userPermissions={userPermissions}
            gangCredits={fighterData.gang?.credits}
            venatorRanksIncomplete={fighterData.gang?.venator_ranks_incomplete}
            editionSlug={editionSlug}
            fighterSpecialisationId={fighterData.fighter?.fighter_specialisation?.fighter_specialisation_id || null}
            fighterSpecialisationName={fighterData.fighter?.fighter_specialisation?.fighter_specialisation || null}
            fighterSubtypes={fighterData.fighter?.fighter_subtypes || []}
            fighterCatalogSubtypes={fighterData.fighter?.fighter_type?.fighter_subtypes || []}
            loadouts={fighterData.loadouts}
            activeLoadoutId={fighterData.activeLoadoutId}
            onSkillsUpdate={(updatedSkills) => {
              setFighterData(prev => ({
                ...prev,
                fighter: prev.fighter ? {
                  ...prev.fighter,
                  skills: updatedSkills
                } : null
              }));
            }}
            onGangCreditsUpdate={(creditsDelta) => {
              setFighterData(prev => {
                const costsNothing = cardCostsNothing(prev.fighter);
                return {
                  ...prev,
                  fighter: prev.fighter ? {
                    ...prev.fighter,
                    credits: costsNothing ? prev.fighter.credits : prev.fighter.credits - creditsDelta
                  } : null,
                  gang: prev.gang ? { ...prev.gang, credits: prev.gang.credits + creditsDelta } : null
                };
              });
            }}
            onXpCreditsUpdate={(xpChange, creditsChange) => {
              setFighterData(prev => {
                const costsNothing = cardCostsNothing(prev.fighter);
                return {
                  ...prev,
                  fighter: prev.fighter ? {
                    ...prev.fighter,
                    xp: (prev.fighter.xp || 0) + xpChange,
                    credits: costsNothing
                      ? prev.fighter.credits
                      : (prev.fighter.credits || 0) + creditsChange
                  } : null
                };
              });
            }}
            onFighterDetailsUpdate={(patch) => {
              setFighterData((prev) => ({
                ...prev,
                fighter: prev.fighter
                  ? {
                      ...prev.fighter,
                      fighter_subtypes: patch.fighter_subtypes ?? prev.fighter.fighter_subtypes,
                      special_rules: patch.special_rules ?? prev.fighter.special_rules,
                      fighter_specialisation:
                        patch.fighter_specialisation !== undefined || patch.fighter_specialisation_id !== undefined
                          ? patch.fighter_specialisation_id
                            ? {
                                fighter_specialisation: patch.fighter_specialisation ?? '',
                                fighter_specialisation_id: patch.fighter_specialisation_id,
                              }
                            : undefined
                          : prev.fighter.fighter_specialisation
                    }
                  : null
              }));
            }}
          />

          <AdvancementsList
            fighterXp={fighterData.fighter?.xp || 0}
            fighterStartingXp={fighterData.fighter?.starting_xp ?? null}
            fighterId={fighterData.fighter?.id || ''}
            editionSlug={fighterData.gang?.edition_slug ?? fighterData.fighter?.edition_slug ?? null}
            fighterSubtypes={fighterData.fighter?.fighter_subtypes || []}
            advancements={fighterData.fighter?.effects?.advancements || []}
            skills={fighterData.fighter?.skills || {}}
            userPermissions={userPermissions}
            gangId={fighterData.gang?.id || ''}
            venatorRanksIncomplete={fighterData.gang?.venator_ranks_incomplete}
            gangTypeId={fighterData.fighter?.fighter_type?.gang_type_id || ''}
            customGangTypeId={fighterData.fighter?.fighter_type?.custom_gang_type_id || ''}
            owningGangTypeId={fighterData.gang?.gang_type_id || ''}
            fighterSpecialRules={fighterData.fighter?.special_rules || []}
            fighterTypeName={fighterData.fighter?.fighter_type?.fighter_type || ''}
            fighterTypeId={fighterData.fighter?.fighter_type?.fighter_type_id || ''}
            fighterSpecialisationId={fighterData.fighter?.fighter_specialisation?.fighter_specialisation_id || ''}
            fighterArchetypeName={fighterData.fighter?.selected_archetype?.name ?? null}
            promotedFromProspect={fighterData.fighter?.promoted_from_prospect ?? false}
            onFighterDetailsUpdate={(patch) => {
              setFighterData((prev) => ({
                ...prev,
                fighter: prev.fighter
                  ? {
                      ...prev.fighter,
                      fighter_subtypes: patch.fighter_subtypes ?? prev.fighter.fighter_subtypes,
                      special_rules: patch.special_rules ?? prev.fighter.special_rules,
                      promoted_from_prospect: patch.promoted_from_prospect ?? prev.fighter.promoted_from_prospect,
                      xp: patch.xp ?? prev.fighter.xp,
                      starting_xp: patch.starting_xp !== undefined ? patch.starting_xp : prev.fighter.starting_xp,
                      fighter_type:
                        patch.fighter_type !== undefined && patch.fighter_type_id !== undefined
                          ? {
                              fighter_type: patch.fighter_type,
                              fighter_type_id: patch.fighter_type_id,
                              // Keep catalog subtypes unless a future patch supplies new ones.
                              fighter_subtypes: prev.fighter.fighter_type?.fighter_subtypes ?? [],
                              gang_type_id: prev.fighter.fighter_type?.gang_type_id ?? null,
                              custom_gang_type_id: prev.fighter.fighter_type?.custom_gang_type_id ?? null,
                            }
                          : prev.fighter.fighter_type,
                      fighter_specialisation:
                        patch.fighter_specialisation !== undefined || patch.fighter_specialisation_id !== undefined
                          ? patch.fighter_specialisation_id
                            ? {
                                fighter_specialisation: patch.fighter_specialisation ?? '',
                                fighter_specialisation_id: patch.fighter_specialisation_id,
                              }
                            : undefined
                          : prev.fighter.fighter_specialisation
                    }
                  : null
              }));
            }}
            onAdvancementUpdate={(updatedAdvancements) => {
              setFighterData(prev => ({
                ...prev,
                fighter: prev.fighter ? {
                  ...prev.fighter,
                  effects: {
                    ...prev.fighter.effects,
                    advancements: updatedAdvancements
                  }
                } : null
              }));
            }}
            onSkillUpdate={(updatedSkills) => {
              setFighterData(prev => ({
                ...prev,
                fighter: prev.fighter ? {
                  ...prev.fighter,
                  skills: updatedSkills
                } : null
              }));
            }}
            onXpCreditsUpdate={(xpChange, creditsChange) => {
              setFighterData(prev => {
                const costsNothing = cardCostsNothing(prev.fighter);
                return {
                  ...prev,
                  fighter: prev.fighter ? {
                    ...prev.fighter,
                    xp: (prev.fighter.xp || 0) + xpChange,
                    credits: costsNothing
                      ? prev.fighter.credits
                      : (prev.fighter.credits || 0) + creditsChange
                  } : null
                };
              });
            }}
          />

          {fighterData.fighter?.is_spyrer && hasSpyrerPowerBoosts(editionSlug) && (
            <PowerBoostsList
              fighterId={fighterData.fighter.id}
              powerBoosts={fighterData.fighter?.effects?.['power-boosts'] || []}
              userPermissions={userPermissions}
              currentKillCount={fighterData.fighter.kill_count ?? 0}
              onPowerBoostUpdate={(updatedPowerBoosts) => {
                setFighterData(prev => ({
                  ...prev,
                  fighter: prev.fighter ? {
                    ...prev.fighter,
                    effects: {
                      ...prev.fighter.effects,
                      'power-boosts': updatedPowerBoosts
                    }
                  } : null
                }));
              }}
              onKillsCreditsUpdate={(killsChange, creditsChange) => {
                setFighterData(prev => ({
                  ...prev,
                  fighter: prev.fighter ? {
                    ...prev.fighter,
                    kill_count: (prev.fighter.kill_count || 0) + killsChange,
                    credits: (prev.fighter.credits || 0) + creditsChange
                  } : null
                }));
              }}
            />
          )}

          {!isVehicle && (
            <InjuriesList
              injuries={[
                ...(fighterData.fighter?.effects?.injuries || []),
                ...(fighterData.fighter?.effects?.['rig-glitches'] || [])
              ]}
              editionSlug={editionSlug}
              fighterId={fighterData.fighter?.id || ''}
              fighterGangId={fighterData.gang?.id}
              fighterCampaigns={fighterData.fighter?.campaigns}
              fighterRecovery={fighterData.fighter?.recovery}
              fighterKilled={fighterData.fighter?.killed}
              fighterCaptured={fighterData.fighter?.captured}
              fighterCapturedByGangId={fighterData.fighter?.captured_by_gang_id ?? null}
              userPermissions={userPermissions}
              fighter_subtypes={fighterData.fighter?.fighter_subtypes || []}
              is_spyrer={fighterData.fighter?.is_spyrer}
              kill_count={fighterData.fighter?.kill_count ?? 0}
              gangCredits={fighterData.gang?.credits ?? 0}
              skills={fighterData.fighter?.skills || {}}
              fighterWeapons={fighterData.equipment
                ?.filter((e: any) => e.equipment_type === 'weapon')
                .map((e: any) => ({
                  id: e.fighter_equipment_id,
                  name: e.equipment_name,
                  equipment_category: e.equipment_category,
                  effect_names: e.effect_names
                }))}
              onEquipmentEffectUpdate={(fighterEquipmentId, effectData) => {
                setFighterData(prev => {
                  if (!prev.fighter) return prev;

                  // Update equipment to recalculate weapon profiles
                  const updatedEquipment = prev.equipment.map((item: Equipment): Equipment => {
                    if (item.fighter_equipment_id === fighterEquipmentId) {
                      if (effectData === null) {
                        // Restore base profiles by removing the effect modifiers
                        const baseProfiles = item.base_weapon_profiles || item.weapon_profiles;
                        return {
                          ...item,
                          weapon_profiles: baseProfiles
                        };
                      } else {
                        // Apply modifiers to weapon profiles
                        const effect = {
                          id: effectData.id,
                          effect_name: effectData.effect_name,
                          fighter_effect_type_id: effectData.fighter_effect_type_id,
                          fighter_equipment_id: fighterEquipmentId,
                          fighter_effect_modifiers: effectData.fighter_effect_modifiers || [],
                          type_specific_data: effectData.type_specific_data,
                          created_at: effectData.created_at
                        };

                        // Store base profiles if not already stored, then apply modifiers
                        const baseProfiles = item.base_weapon_profiles || item.weapon_profiles || [];
                        const modifiedProfiles = applyWeaponModifiers(baseProfiles, [effect]);

                        return {
                          ...item,
                          base_weapon_profiles: baseProfiles,
                          weapon_profiles: modifiedProfiles
                        };
                      }
                    }
                    return item;
                  });

                  // Update fighter effects - add/remove effect from equipment category
                  let updatedEffects = prev.fighter.effects;
                  if (effectData === null) {
                    // Remove effect with matching fighter_equipment_id from equipment category
                    updatedEffects = {
                      ...updatedEffects,
                      equipment: updatedEffects.equipment.filter(e => e.fighter_equipment_id !== fighterEquipmentId)
                    };
                  } else {
                    // Add new effect to equipment category
                    const newEffect: FighterEffect = {
                      id: effectData.id,
                      effect_name: effectData.effect_name,
                      fighter_effect_type_id: effectData.fighter_effect_type_id,
                      fighter_equipment_id: fighterEquipmentId ?? undefined,
                      fighter_effect_modifiers: effectData.fighter_effect_modifiers || [],
                      type_specific_data: effectData.type_specific_data,
                      created_at: effectData.created_at
                    };
                    updatedEffects = {
                      ...updatedEffects,
                      equipment: [...updatedEffects.equipment, newEffect]
                    };
                  }

                  return {
                    ...prev,
                    fighter: {
                      ...prev.fighter,
                      effects: updatedEffects
                    },
                    equipment: updatedEquipment
                  };
                });
              }}
              onInjuryUpdate={(updatedInjuries, recoveryStatus, capturedStatus, capturedByGangId, killedStatus) => {
                setFighterData(prev => {
                  if (!prev.fighter) return prev;

                  // Separate lasting injuries and rig-glitches based on whether fighter is a Spyrer
                  // For Spyrers, all go to rig-glitches; for others, all go to lasting injuries
                  const isSpyrer = prev.fighter.is_spyrer;

                  return {
                    ...prev,
                    fighter: {
                      ...prev.fighter,
                      recovery: recoveryStatus !== undefined ? recoveryStatus : prev.fighter.recovery,
                      killed: killedStatus !== undefined ? killedStatus : prev.fighter.killed,
                      captured: capturedStatus !== undefined ? capturedStatus : prev.fighter.captured,
                      captured_by_gang_id: capturedByGangId !== undefined ? capturedByGangId : prev.fighter.captured_by_gang_id,
                      effects: {
                        ...prev.fighter.effects,
                        injuries: isSpyrer ? [] : updatedInjuries,
                        'rig-glitches': isSpyrer ? updatedInjuries : []
                      }
                    }
                  };
                });
              }}
              onSkillsUpdate={(updatedSkills) => {
                setFighterData(prev => ({
                  ...prev,
                  fighter: prev.fighter ? {
                    ...prev.fighter,
                    skills: updatedSkills
                  } : null
                }));
              }}
              onKillCountUpdate={(newKillCount) => {
                setFighterData(prev => ({
                  ...prev,
                  fighter: prev.fighter ? {
                    ...prev.fighter,
                    kill_count: newKillCount
                  } : null
                }));
              }}
              onGangFinancialsUpdate={(financials) => {
                setFighterData(prev => ({
                  ...prev,
                  gang: prev.gang ? {
                    ...prev.gang,
                    credits: financials.credits,
                    rating: financials.rating,
                    wealth: financials.wealth
                  } : prev.gang
                }));
              }}
            />
          )}

          {/* Vehicle Lasting Damage Section - the vehicle is either an attached row (N23) or the fighter itself (N26) */}
          {vehicleView && (
            <VehicleDamagesList
              damages={vehicleView.effects?.["lasting damages"] || []}
              onDamageUpdate={(updatedDamages) => {
                setFighterData(prev => {
                  if (!prev.fighter) return prev;
                  const vehicleId = vehicleView.vehicleId;
                  return {
                    ...prev,
                    fighter: {
                      ...prev.fighter,
                      vehicles: vehicleId
                        ? prev.fighter.vehicles?.map(v =>
                            v.id === vehicleId
                              ? { ...v, effects: { ...v.effects, "lasting damages": updatedDamages } }
                              : v
                          )
                        : prev.fighter.vehicles,
                      effects: vehicleId
                        ? prev.fighter.effects
                        : { ...prev.fighter.effects, "lasting damages": updatedDamages }
                    }
                  };
                });
              }}
              onFighterStatusUpdate={(status) => {
                setFighterData(prev => {
                  if (!prev.fighter) return prev;
                  return {
                    ...prev,
                    fighter: {
                      ...prev.fighter,
                      ...(status.recovery !== undefined && { recovery: status.recovery }),
                      ...(status.captured !== undefined && { captured: status.captured }),
                      ...(status.capturedByGangId !== undefined && {
                        captured_by_gang_id: status.capturedByGangId
                      }),
                      ...(status.killed !== undefined && { killed: status.killed })
                    }
                  };
                });
              }}
              fighterId={fighterData.fighter?.id || ''}
              vehicleId={vehicleView.vehicleId}
              gangId={fighterData.gang?.id || ''}
              vehicle={vehicle}
              gangCredits={fighterData.gang?.credits || 0}
              onGangCreditsUpdate={(newCredits) => {
                setFighterData(prev => ({
                  ...prev,
                  gang: prev.gang ? { ...prev.gang, credits: newCredits } : null
                }));
              }}
              userPermissions={userPermissions}
              editionSlug={editionSlug}
              fighterCampaigns={fighterData.fighter?.campaigns}
              fighterRecovery={fighterData.fighter?.recovery}
            />
          )}

          {/* Notes Section */}
          <div className="mt-6">
            {fighterData.fighter && (
              <FighterNotes
                fighterId={fighterData.fighter.id}
                initialNote={fighterData.fighter.note}
                initialNoteBackstory={fighterData.fighter.note_backstory}
                onNoteUpdate={(updatedNote) => {
                  setFighterData(prev => ({
                    ...prev,
                    fighter: prev.fighter ? { ...prev.fighter, note: updatedNote } : null
                  }));
                }}
                onNoteBackstoryUpdate={(updatedNoteBackstory) => {
                  setFighterData(prev => ({
                    ...prev,
                    fighter: prev.fighter ? { ...prev.fighter, note_backstory: updatedNoteBackstory } : null
                  }));
                }}
                userPermissions={userPermissions}
              />
            )}
          </div>

          {/* Action buttons */}
          <FighterActions
            fighter={{
              id: fighterData.fighter.id,
              fighter_name: fighterData.fighter.fighter_name,
              killed: fighterData.fighter.killed,
              retired: fighterData.fighter.retired,
              enslaved: fighterData.fighter.enslaved,
              starved: fighterData.fighter.starved,
              recovery: fighterData.fighter.recovery,
              captured: fighterData.fighter.captured,
              credits: fighterData.fighter.credits || 0,
              // Refund is computed server-side in app/fighter/[id]/page.tsx so that Exotic Beast
              // Advancements are excluded (only the beast's base cost + beast equipment count).
              // Falls back to a client-side computation if the server value isn't available.
              refund_credits: typeof (fighterData.fighter as any).refund_credits === 'number'
                ? (fighterData.fighter as any).refund_credits
                : (fighterData.fighter.base_credits || 0) + (fighterData.equipment || []).reduce((sum: number, item: Equipment) => {
                    if (item.beast_cost_breakdown) {
                      return sum + item.beast_cost_breakdown.base + item.beast_cost_breakdown.equipment;
                    }
                    return sum + (item.cost || 0);
                  }, 0),
              cost_adjustment: fighterData.fighter.cost_adjustment || 0,
              base_credits: fighterData.fighter.base_credits || 0,
              base_copy_cost: fighterData.fighter.base_copy_cost || 0,
              is_spyrer: fighterData.fighter.is_spyrer,
              // These feed the delete guard for cards that come with an item.
              fighter_subtypes: fighterData.fighter?.fighter_subtypes,
              owner_name: fighterData.fighter?.owner_name,
              stash_value: fighterData.fighter?.stash_value,
              campaigns: fighterData.fighter?.campaigns,
              vehicles: fighterData.fighter?.vehicles?.map(v => ({
                id: v.id,
                vehicle_name: v.vehicle_name,
                cost: v.cost || 0,
                equipment: v.equipment?.map(e => ({
                  purchase_cost: e.cost || 0
                }))
              }))
            }}
            gang={{ id: fighterData.gang?.id || '', user_id: fighterData.gang?.user_id, gang_name: fighterData.gang?.name, gang_type: fighterData.gang?.gang_type, credits: fighterData.gang?.credits }}
            fighterId={fighterId}
            editionSlug={editionSlug}
            userPermissions={userPermissions}
            lockedInTrade={!!initialFighterData.fighter?.locked_in_trade}
            onFighterUpdate={() => {}}
            onStatusMutate={(optimistic, gangCreditsDelta, action) => {
              const snapshot = structuredClone(fighterData);
              setFighterData(prev => {
                if (!prev.fighter) {
                  return {
                    ...prev,
                    fighter: null,
                    gang: typeof gangCreditsDelta === 'number' && prev.gang
                      ? { ...prev.gang, credits: prev.gang.credits + gangCreditsDelta }
                      : prev.gang
                  };
                }

                const isResurrecting = action === 'kill' && prev.fighter.killed === true && optimistic.killed === false;
                const removeKilledStatusEffect = (effect: FighterEffect) => {
                  const typeSpecificData = effect.type_specific_data && typeof effect.type_specific_data === 'object'
                    ? effect.type_specific_data
                    : {};

                  return !(typeSpecificData.killed === 'true' || typeSpecificData.killed === true);
                };

                return {
                  ...prev,
                  fighter: {
                    ...prev.fighter,
                    ...optimistic,
                    effects: isResurrecting
                      ? {
                          ...prev.fighter.effects,
                          injuries: (prev.fighter.effects?.injuries || []).filter(removeKilledStatusEffect),
                          'rig-glitches': (prev.fighter.effects?.['rig-glitches'] || []).filter(removeKilledStatusEffect)
                        }
                      : prev.fighter.effects
                  } as Fighter,
                  gang: typeof gangCreditsDelta === 'number' && prev.gang
                    ? { ...prev.gang, credits: prev.gang.credits + gangCreditsDelta }
                    : prev.gang
                };
              });
              return snapshot;
            }}
            onStatusError={(snapshot) => {
              if (snapshot) setFighterData(snapshot);
            }}
            onStatusSuccess={(result) => {
              const updatedGang = result?.data?.gang;
              if (!updatedGang) return;

              setFighterData(prev => ({
                ...prev,
                gang: prev.gang ? {
                  ...prev.gang,
                  credits: updatedGang.credits,
                  rating: updatedGang.rating ?? prev.gang.rating,
                  wealth: updatedGang.wealth ?? prev.gang.wealth
                } : prev.gang
              }));
            }}
          />


          {uiState.modals.addXp && fighterData.fighter && (
            <FighterXpModal
              fighterId={fighterId}
              currentXp={fighterData.fighter.xp ?? 0}
              currentTotalXp={fighterData.fighter.total_xp ?? 0}
              currentKills={fighterData.fighter.kills ?? 0}
              currentKillCount={fighterData.fighter.kill_count ?? 0}
              is_spyrer={fighterData.fighter.is_spyrer}
              gangId={fighterData.gang?.id}
              campaignId={fighterData.fighter?.campaigns?.[0]?.campaign_id}
              editionSlug={fighterData.gang?.edition_slug ?? fighterData.fighter?.edition_slug ?? null}
              onClose={() => handleModalToggle('addXp', false)}
              onXpUpdated={handleXpUpdated}
            />
          )}

          {uiState.modals.editFighter && fighterData.fighter && (
            <EditFighterModal
              fighter={convertToFighterProps({ ...fighterData.fighter, edition_slug: editionSlug })}
              initialValues={{
                name: fighterData.fighter.fighter_name,
                label: fighterData.fighter.label || '',
                kills: fighterData.fighter.kills || 0,
                kill_count: fighterData.fighter.kill_count,
                costAdjustment: String(fighterData.fighter.cost_adjustment || 0)
              }}
              gangId={fighterData.gang?.id || ''}
              gangTypeId={fighterData.fighter?.fighter_type?.gang_type_id}
              customGangTypeId={fighterData.fighter?.fighter_type?.custom_gang_type_id}
              owningGangTypeId={fighterData.gang?.gang_type_id}
              is_spyrer={fighterData.fighter.is_spyrer}
              onClose={() => handleModalToggle('editFighter', false)}
              onEditMutate={(optimistic) => {
                const snapshot = structuredClone(fighterData);
                setFighterData(prev => ({
                  ...prev,
                  fighter: prev.fighter ? {
                    ...prev.fighter,
                    ...optimistic,
                    // Ensure type shape matches `Fighter` interface
                    fighter_type: optimistic?.fighter_type ? (optimistic.fighter_type as any) : prev.fighter.fighter_type,
                    fighter_specialisation: optimistic && 'fighter_specialisation' in optimistic
                      ? (optimistic.fighter_specialisation as any)
                      : prev.fighter.fighter_specialisation,
                    // Optimistically adjust credits if cost_adjustment changes
                    credits: (() => {
                      const newAdj = (optimistic as any)?.cost_adjustment;
                      if (typeof newAdj === 'number') {
                        const prevAdj = prev.fighter?.cost_adjustment || 0;
                        const prevBase = (prev.fighter?.credits || 0) - prevAdj;
                        return prevBase + newAdj;
                      }
                      return prev.fighter.credits;
                    })()
                  } : null
                }));
                return snapshot;
              }}
              onEditError={(snapshot) => {
                setFighterData(snapshot);
              }}
              onEditSuccess={(serverFighter) => {
                // Keep optimistic effect overlay until server revalidation replaces state;
                // just merge returned fighter fields (serverFighter usually doesn't include effects)
                if (serverFighter) {
                  setFighterData(prev => ({
                    ...prev,
                    fighter: prev.fighter ? { ...prev.fighter, ...serverFighter } : null
                  }));
                }
              }}
            />
          )}

          {uiState.modals.addWeapon && fighterData.fighter && fighterData.gang && (
            <ItemModal
              title="Equipment"
              onClose={() => handleModalToggle('addWeapon', false)}
              gangCredits={fighterData.gang.credits}
              gangId={fighterData.gang.id}
              gangTypeId={fighterData.gang.gang_type_id}
              fighterId={fighterData.fighter.id}
              fighterTypeId={fighterData.fighter.fighter_type.fighter_type_id}
              fighterCredits={fighterData.fighter.credits}
              fighterHasLegacy={Boolean((fighterData as any)?.fighter?.fighter_gang_legacy_id)}
              fighterLegacyName={(fighterData as any)?.fighter?.fighter_gang_legacy?.name}
              isCustomFighter={Boolean((fighterData as any)?.fighter?.custom_fighter_type_id)}
              fighterWeapons={(fighterData.equipment || []).filter(eq => eq.equipment_type === 'weapon').map(eq => ({ id: eq.fighter_equipment_id, name: eq.equipment_name, equipment_category: eq.equipment_category, effect_names: eq.effect_names }))}
              {...campaignProps}
              gangReputation={fighterData.gang?.reputation}
              editionSlug={editionSlug}
              gangTradePoints={fighterData.gang?.trade_points}
              onPurchaseRequest={(payload) => { purchaseHandlerRef.current?.(payload); }}
            />
          )}

          {/* N23 only: scoped to the `vehicles` row's vehicle_types catalog */}
          {uiState.modals.addVehicleEquipment && fighterData.fighter && fighterData.gang && vehicle && (
            <ItemModal
              title="Add Vehicle Equipment"
              onClose={() => handleModalToggle('addVehicleEquipment', false)}
              gangCredits={fighterData.gang.credits}
              gangId={fighterData.gang.id}
              gangTypeId={fighterData.gang.gang_type_id}
              fighterId={fighterData.fighter.id}
              fighterTypeId={fighterData.fighter.fighter_type.fighter_type_id}
              fighterCredits={fighterData.fighter.credits}
              vehicleId={vehicle?.id}
              vehicleTypeId={vehicle?.vehicle_type_id}
              isVehicleEquipment={Boolean(vehicle)}
              allowedCategories={vehicle ? VEHICLE_EQUIPMENT_CATEGORIES : undefined}
              {...campaignProps}
              gangReputation={fighterData.gang?.reputation}
              editionSlug={editionSlug}
              gangTradePoints={fighterData.gang?.trade_points}
              onPurchaseRequest={(payload) => { vehiclePurchaseHandlerRef.current?.(payload); }}
            />
          )}
        </div>
      </div>
    </main>
  );
}
