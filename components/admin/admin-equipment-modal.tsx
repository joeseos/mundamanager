'use client';

import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { HiX } from "react-icons/hi";
import { LuTrash2 } from 'react-icons/lu';
import { toast } from 'sonner';
import { AvailabilityPicker, combineAvailability, parseAvailability } from '@/components/ui/availability-picker';
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import Modal from "@/components/ui/modal";
import { WeaponProfileFields } from '@/components/ui/weapon-profile-fields';
import { EditionSelect, editionSlugOf, useEditions } from '@/components/edition-select';
import { AdminFighterEffects } from "@/components/admin/admin-fighter-effects";
import { AdminTradingPost } from "@/components/admin/admin-trading-post";
import { CountLimitsEditor, GangOriginOptions, GangScopeSelects, GangSubtypeOptions, formatGangScope } from "@/components/admin/gang-scope-options";
import { hasLethalityStatline, hasTradePoints } from '@/types/edition';
import { EquipmentGangAvailability, EquipmentGangCost, EquipmentGrantOption, EquipmentGrants, WeaponProfileInput, emptyWeaponProfile } from "@/types/equipment";
import { FighterType } from "@/types/fighter";
import { FighterEffectCategory, FighterEffectType } from "@/types/fighter-effect";
import { CountLimit, FighterTypeGrant } from "@/types/fighter-type";
import { isValidTradePoints } from '@/utils/campaigns/resources';
import { formatFighterSubtypeDisplay } from '@/utils/fighterSubtypeDisplay';
import { getFighterSubtypeSortRank } from "@/utils/fighterSubtypeRank";

interface AdminEquipmentModalProps {
  mode: 'add' | 'edit';
  onClose: () => void;
}

interface EquipmentCategory {
  id: string;
  category_name: string;
  edition_id?: string | null;
}

/** A row of the equipment dropdowns. */
interface EquipmentOption {
  id: string;
  equipment_name: string;
  edition_id?: string | null;
}

const EQUIPMENT_TYPES = [
  { value: 'wargear', label: 'Wargear' },
  { value: 'weapon', label: 'Weapon' },
  { value: 'vehicle_upgrade', label: 'Vehicle Upgrade' },
] as const;
type EquipmentType = typeof EQUIPMENT_TYPES[number]['value'];

const FLAGS = [
  {
    key: 'core_equipment',
    label: 'Exclusive to a single Fighter',
    description: "I.e. the 'Canine jaws' of the Hacked Cyber-mastiff (Exotic Beast).",
  },
  {
    key: 'is_editable',
    label: 'Editable After Purchase',
    description: 'Allows adding/removing effects on this equipment after purchase.',
  },
  {
    key: 'is_consumable',
    label: 'Consumable',
    description: 'Can be consumed by the fighter (e.g. chem-alchemy, Limited ammo).',
  },
  {
    key: 'stash_only',
    label: 'Gang Stash Only',
    description: 'Only bought into the gang stash, and stays there (e.g. the Trazior Pattern Sentry Gun).',
  },
] as const;
type FlagKey = typeof FLAGS[number]['key'];
const NO_FLAGS = Object.fromEntries(FLAGS.map(flag => [flag.key, false])) as Record<FlagKey, boolean>;

/** GET /api/admin/equipment?id= */
interface EquipmentDetails extends Record<FlagKey, boolean | null> {
  equipment_name: string;
  availability: string | null;
  cost: number | null;
  trade_points: string;
  equipment_category_id: string;
  equipment_type: EquipmentType;
  edition_id: string;
  grants_equipment: EquipmentGrants | null;
  weapon_profiles: WeaponProfileInput[];
  gang_costs: EquipmentGangCost[];
  gang_availabilities: EquipmentGangAvailability[];
  count_limits: CountLimit[];
  trading_post_ids: string[];
  fighter_effects: FighterEffectType[];
  fighter_type_grants: FighterTypeGrant[];
}

// The per-gang cost and availability sections, in display order. scope is the row's one set column.
const SCOPE_SECTIONS = [
  { kind: 'cost', scope: 'gang_type_id' },
  { kind: 'availability', scope: 'gang_type_id' },
  { kind: 'cost', scope: 'gang_origin_id' },
  { kind: 'availability', scope: 'gang_origin_id' },
  { kind: 'availability', scope: 'gang_subtype_id' },
] as const;
type ScopeSection = typeof SCOPE_SECTIONS[number];

const EMPTY_SCOPE_DRAFT = { scopeId: '', cost: '', availLetter: '', availNumber: 6, exclusive: false };

const EMPTY_GRANT: FighterTypeGrant = {
  fighter_type_id: null,
  gang_type_id: null,
  gang_origin_id: null,
  gang_subtype_id: null,
  fighter_subtype: null,
  fighter_specialisation_id: null,
  excluded: false,
};

// Omits excluded, as fighter_type_equipment_fighter_scope_uidx does, so a grant and a deny for
// one scope collide.
const grantKey = (grant: FighterTypeGrant) =>
  [grant.fighter_type_id, grant.gang_type_id, grant.gang_origin_id, grant.gang_subtype_id,
    grant.fighter_subtype, grant.fighter_specialisation_id]
    .map(part => part ?? '')
    .join('|');

const fighterTypeLabel = (ft: FighterType, editionSlug?: string | null) => {
  const suffix = [ft.fighter_variant, ft.fighter_specialisation]
    .filter(Boolean)
    .map(n => ` - ${n}`)
    .join('');
  return `${ft.gang_type} - ${ft.fighter_type} (${formatFighterSubtypeDisplay(ft.fighter_subtypes, editionSlug)})${suffix}`;
};

// A blank edition shows every edition's rows
const inEdition = <T extends { edition_id?: string | null }>(list: T[], editionId: string) =>
  editionId ? list.filter(item => item.edition_id === editionId) : list;

// Stable fallbacks, so memos over the lists don't rerun every render
const NO_FIGHTER_TYPES: FighterType[] = [];
const NO_EFFECT_CATEGORIES: FighterEffectCategory[] = [];

/**
 * Add and Edit Equipment. Edit first picks an existing item and loads it into
 * the form; Add starts from a blank form. Both save every field.
 */
export function AdminEquipmentModal({ mode, onClose }: AdminEquipmentModalProps) {
  const isEdit = mode === 'edit';
  const queryClient = useQueryClient();

  const [editionId, setEditionId] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  // The item being edited; empty when adding
  const [selectedEquipmentId, setSelectedEquipmentId] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  const [equipmentName, setEquipmentName] = useState('');
  const [equipmentCategory, setEquipmentCategory] = useState('');
  const [equipmentType, setEquipmentType] = useState<EquipmentType | ''>('');
  const [cost, setCost] = useState('');
  const [availLetter, setAvailLetter] = useState('C');
  const [availNumber, setAvailNumber] = useState(6);
  const [tradePoints, setTradePoints] = useState('0');
  const [flags, setFlags] = useState(NO_FLAGS);
  const [grantsEquipment, setGrantsEquipment] = useState<EquipmentGrants | null>(null);
  const [weaponProfiles, setWeaponProfiles] = useState<WeaponProfileInput[]>([emptyWeaponProfile()]);
  const [countLimits, setCountLimits] = useState<CountLimit[]>([]);
  const [tradingPostIds, setTradingPostIds] = useState<string[]>([]);
  const [fighterEffects, setFighterEffects] = useState<FighterEffectType[]>([]);

  const [gangCosts, setGangCosts] = useState<EquipmentGangCost[]>([]);
  const [gangAvailabilities, setGangAvailabilities] = useState<EquipmentGangAvailability[]>([]);
  // One per-gang dialog is open at a time, so they share one draft
  const [openScopeSection, setOpenScopeSection] = useState<ScopeSection | null>(null);
  const [scopeDraft, setScopeDraft] = useState(EMPTY_SCOPE_DRAFT);

  const [fighterTypeGrants, setFighterTypeGrants] = useState<FighterTypeGrant[]>([]);
  // The scoped grant being added; null while its dialog is closed
  const [grantDraft, setGrantDraft] = useState<FighterTypeGrant | null>(null);

  const { data: editions = [] } = useEditions();
  const editionSlug = editionSlugOf(editions, editionId);
  // N26 uses Trade Points instead of Availability
  const showTradePoints = hasTradePoints(editionSlug);
  const showAvailability = !showTradePoints;
  // N26 weapons are described with SR/LR/Str/AP/Lethality; N23 with Rng, Acc,
  // Str, AP, D and Am. Only the stats the selected edition uses are offered.
  const usesLethality = hasLethalityStatline(editionSlug);

  const { data: categories = [] } = useQuery<EquipmentCategory[]>({
    queryKey: ['admin-equipment-categories'],
    queryFn: async () => {
      const response = await fetch('/api/admin/equipment/categories');
      if (!response.ok) throw new Error('Failed to fetch categories');
      return response.json();
    },
    staleTime: 5 * 60 * 1000,
  });

  const { data: equipmentList = [] } = useQuery<EquipmentOption[]>({
    queryKey: ['admin-equipment-list', categoryFilter],
    queryFn: async () => {
      const response = await fetch(`/api/admin/equipment?equipment_category=${encodeURIComponent(categoryFilter)}`);
      if (!response.ok) throw new Error('Failed to fetch equipment');
      return response.json();
    },
    enabled: !!categoryFilter,
    staleTime: 5 * 60 * 1000,
  });

  const { data: equipmentDetails } = useQuery<EquipmentDetails>({
    queryKey: ['admin-equipment-details', selectedEquipmentId],
    queryFn: async () => {
      const response = await fetch(`/api/admin/equipment?id=${selectedEquipmentId}`);
      if (!response.ok) throw new Error('Failed to fetch equipment details');
      return response.json();
    },
    enabled: !!selectedEquipmentId,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    meta: { errorMessage: 'Failed to load equipment' },
  });

  // Fills the form each time details arrive: on a pick, and with the new row ids after a save.
  // Every field is set, so nothing of the previous item can be saved onto this one.
  const [loadedDetails, setLoadedDetails] = useState<EquipmentDetails>();
  if (equipmentDetails && equipmentDetails !== loadedDetails) {
    setLoadedDetails(equipmentDetails);
    const availability = parseAvailability(equipmentDetails.availability);
    setEditionId(equipmentDetails.edition_id);
    setEquipmentName(equipmentDetails.equipment_name);
    setEquipmentCategory(equipmentDetails.equipment_category_id);
    setEquipmentType(equipmentDetails.equipment_type);
    setCost(equipmentDetails.cost?.toString() ?? '');
    setAvailLetter(availability.letter || 'C');
    setAvailNumber(availability.number);
    setTradePoints(equipmentDetails.trade_points);
    setFlags(Object.fromEntries(
      FLAGS.map(flag => [flag.key, equipmentDetails[flag.key] ?? false])
    ) as Record<FlagKey, boolean>);
    setGrantsEquipment(equipmentDetails.grants_equipment);
    setWeaponProfiles(equipmentDetails.weapon_profiles.length > 0
      ? equipmentDetails.weapon_profiles.map(profile => ({
          ...profile,
          // Both nullable, and the inputs are controlled
          lethality: profile.lethality ?? '',
          traits: profile.traits ?? '',
          // Stored as the item's own id; blank is "Use This Weapon"
          weapon_group_id: profile.weapon_group_id === selectedEquipmentId ? null : profile.weapon_group_id,
        }))
      : [emptyWeaponProfile()]);
    setGangCosts(equipmentDetails.gang_costs);
    setGangAvailabilities(equipmentDetails.gang_availabilities);
    setCountLimits(equipmentDetails.count_limits);
    setTradingPostIds(equipmentDetails.trading_post_ids);
    setFighterEffects(equipmentDetails.fighter_effects);
    setFighterTypeGrants(equipmentDetails.fighter_type_grants);
  }

  const pickEquipment = (equipmentId: string) => {
    setSelectedEquipmentId(equipmentId);
    // So an item already in the cache fills the form again
    setLoadedDetails(undefined);
  };

  // The lists below fill and label the form, so Edit loads them with the picked item
  const needsLists = !isEdit || !!selectedEquipmentId;
  const showForm = !isEdit || !!equipmentDetails;

  // Same request and key as the Edit Skill modal
  const { data: allEquipment = [] } = useQuery<EquipmentOption[]>({
    queryKey: ['admin-equipment-slim'],
    queryFn: async () => {
      const response = await fetch('/api/admin/equipment?slim=true');
      if (!response.ok) throw new Error('Failed to fetch equipment');
      return response.json();
    },
    enabled: needsLists,
    staleTime: 5 * 60 * 1000,
  });

  const { data: weapons = [] } = useQuery<EquipmentOption[]>({
    queryKey: ['admin-weapons'],
    queryFn: async () => {
      const response = await fetch('/api/admin/equipment?equipment_type=weapon&slim=true');
      if (!response.ok) throw new Error('Failed to fetch weapons');
      return response.json();
    },
    enabled: needsLists && equipmentType === 'weapon',
    staleTime: 5 * 60 * 1000,
  });

  // Same request and key as the Gang Lineages modal
  const { data: fighterTypes = NO_FIGHTER_TYPES } = useQuery<FighterType[]>({
    queryKey: ['admin-fighter-types'],
    queryFn: async () => {
      const response = await fetch('/api/admin/fighter-types');
      if (!response.ok) throw new Error('Failed to fetch fighter types');
      return response.json();
    },
    enabled: needsLists,
    staleTime: 5 * 60 * 1000,
  });

  const { data: tradingPostTypes = [] } = useQuery<Array<{ id: string; trading_post_name: string; edition_id?: string | null }>>({
    queryKey: ['admin-trading-post-types'],
    queryFn: async () => {
      const response = await fetch('/api/admin/equipment/trading-post-types');
      if (!response.ok) throw new Error('Failed to fetch trading post types');
      return response.json();
    },
    enabled: needsLists,
    staleTime: 5 * 60 * 1000,
  });

  const { data: effectCategories = NO_EFFECT_CATEGORIES } = useQuery<FighterEffectCategory[]>({
    queryKey: ['admin-fighter-effect-categories'],
    queryFn: async () => {
      const response = await fetch('/api/admin/fighter-effects?categories=true');
      if (!response.ok) throw new Error('Failed to fetch fighter effect categories');
      return response.json();
    },
    enabled: needsLists,
    staleTime: 5 * 60 * 1000,
  });

  const { data: gangTypes = [] } = useQuery<Array<{ id: string; gang_type: string; edition_id?: string | null }>>({
    queryKey: ['admin-gang-types'],
    queryFn: async () => {
      const response = await fetch('/api/admin/gang-types');
      if (!response.ok) throw new Error('Failed to fetch gang types');
      return response.json();
    },
    enabled: needsLists,
    staleTime: 5 * 60 * 1000,
  });

  const { data: gangOrigins = [] } = useQuery<Array<{ id: string; origin_name: string; edition_id?: string | null }>>({
    queryKey: ['admin-gang-origins'],
    queryFn: async () => {
      const response = await fetch('/api/admin/gang-origins');
      if (!response.ok) throw new Error('Failed to fetch gang origins');
      return response.json();
    },
    enabled: needsLists,
    staleTime: 5 * 60 * 1000,
  });

  const { data: gangSubtypes = [] } = useQuery<Array<{ id: string; subtype: string; edition_id?: string | null }>>({
    queryKey: ['gang-subtype-types'],
    queryFn: async () => {
      const response = await fetch('/api/gang-subtype-types');
      if (!response.ok) throw new Error('Failed to fetch gang subtypes');
      return response.json();
    },
    enabled: needsLists,
    staleTime: 5 * 60 * 1000,
  });

  const { data: fighterSubtypes = [] } = useQuery<Array<{ id: string; subtype_name: string; edition_id?: string | null }>>({
    queryKey: ['admin-fighter-subtypes'],
    queryFn: async () => {
      const response = await fetch('/api/admin/fighter-subtypes');
      if (!response.ok) throw new Error('Failed to fetch fighter subtypes');
      return response.json();
    },
    enabled: needsLists,
    staleTime: 5 * 60 * 1000,
  });

  // Shared by every edition
  const { data: specialisations = [] } = useQuery<Array<{ id: string; specialisation_name: string }>>({
    queryKey: ['admin-fighter-specialisations'],
    queryFn: async () => {
      const response = await fetch('/api/admin/fighter-specialisations');
      if (!response.ok) throw new Error('Failed to fetch fighter specialisations');
      return response.json();
    },
    enabled: needsLists,
    staleTime: 5 * 60 * 1000,
  });

  const filteredCategories = inEdition(categories, editionId);
  const filteredGangTypes = inEdition(gangTypes, editionId);
  const filteredGangOrigins = inEdition(gangOrigins, editionId);
  const filteredGangSubtypes = inEdition(gangSubtypes, editionId);

  const filteredFighterTypes = useMemo(
    () => [...inEdition(fighterTypes, editionId)].sort((a, b) =>
      a.gang_type.localeCompare(b.gang_type)
      // Subtype priority is per fighter type's own edition
      || getFighterSubtypeSortRank(a.fighter_subtypes, editionSlugOf(editions, a.edition_id))
        - getFighterSubtypeSortRank(b.fighter_subtypes, editionSlugOf(editions, b.edition_id))
      || a.fighter_type.localeCompare(b.fighter_type)
    ),
    [fighterTypes, editionId, editions]
  );

  const fighterTypeOptions = useMemo(
    () => filteredFighterTypes.map(ft => ({
      id: ft.id,
      label: fighterTypeLabel(ft, editionSlugOf(editions, ft.edition_id)),
    })),
    [filteredFighterTypes, editions]
  );

  const handleEditionChange = (newEditionId: string) => {
    setEditionId(newEditionId);

    if (isEdit) {
      // The pickers offer only this edition's items. categoryFilter is a name, which can
      // exist in both editions.
      pickEquipment('');
      setCategoryFilter(prev =>
        inEdition(categories, newEditionId).some(category => category.category_name === prev) ? prev : ''
      );
      return;
    }

    // Everything picked so far belongs to the edition being left
    setEquipmentCategory('');
    setGrantsEquipment(null);
    setGangCosts([]);
    setGangAvailabilities([]);
    setFighterTypeGrants([]);
    setCountLimits([]);
    setTradingPostIds([]);
    setFighterEffects(prev => prev.map(effect => ({
      ...effect,
      type_specific_data: {
        ...effect.type_specific_data,
        skill_ids: undefined,
        fighter_subtype_ids_to_add: undefined,
        fighter_subtype_ids_to_remove: undefined,
      },
    })));
    // Stats the new edition does not use are no longer rendered, but would still be saved
    const unusedStats = hasLethalityStatline(editionSlugOf(editions, newEditionId))
      ? { acc_short: '', acc_long: '', damage: '', ammo: '' }
      : { lethality: '' };
    setWeaponProfiles(prev => prev.map(profile => ({ ...profile, ...unusedStats, weapon_group_id: null })));
  };

  const handleProfileChange = (index: number, field: keyof WeaponProfileInput, value: string | number) => {
    setWeaponProfiles(prev => prev.map((profile, i) => i === index ? { ...profile, [field]: value } : profile));
  };

  const updateGrantOption = (index: number, patch: Partial<EquipmentGrantOption>) => {
    setGrantsEquipment(prev => prev && {
      ...prev,
      options: prev.options.map((option, i) => i === index ? { ...option, ...patch } : option),
    });
  };

  const scopes = {
    gang_type_id: {
      noun: 'Gang',
      addLabel: 'Add Gang',
      selectLabel: 'Gang Type',
      options: filteredGangTypes.map(gang => <option key={gang.id} value={gang.id}>{gang.gang_type}</option>),
      isEmpty: filteredGangTypes.length === 0,
      nameOf: (id: string | null) => gangTypes.find(gang => gang.id === id)?.gang_type ?? '…',
    },
    gang_origin_id: {
      noun: 'Gang Origin',
      addLabel: 'Add Origin',
      selectLabel: 'Gang Origin',
      options: <GangOriginOptions origins={filteredGangOrigins} />,
      isEmpty: filteredGangOrigins.length === 0,
      nameOf: (id: string | null) => gangOrigins.find(origin => origin.id === id)?.origin_name ?? '…',
    },
    gang_subtype_id: {
      noun: 'Gang Subtype',
      addLabel: 'Add Subtype',
      selectLabel: 'Gang Subtype',
      options: <GangSubtypeOptions subtypes={filteredGangSubtypes} editionSlug={editionSlug} />,
      isEmpty: filteredGangSubtypes.length === 0,
      nameOf: (id: string | null) => gangSubtypes.find(subtype => subtype.id === id)?.subtype ?? '…',
    },
  };

  const scopeTitle = ({ kind, scope }: ScopeSection) =>
    `${kind === 'cost' ? 'Cost' : 'Availability'} per ${scopes[scope].noun}`;

  const scopeChips = ({ kind, scope }: ScopeSection) => kind === 'cost'
    ? gangCosts.filter(row => row[scope]).map(row => ({
        id: row[scope],
        label: `${scopes[scope].nameOf(row[scope])} (${row.adjusted_cost} credits)`,
        remove: () => setGangCosts(prev => prev.filter(other => other !== row)),
      }))
    : gangAvailabilities.filter(row => row[scope]).map(row => ({
        id: row[scope],
        label: `${scopes[scope].nameOf(row[scope])} (${[
          row.availability && `Availability: ${row.availability}`,
          row.exclusive && 'Exclusive',
        ].filter(Boolean).join(', ')})`,
        remove: () => setGangAvailabilities(prev => prev.filter(other => other !== row)),
      }));

  const closeScopeDialog = () => {
    setOpenScopeSection(null);
    setScopeDraft(EMPTY_SCOPE_DRAFT);
  };

  const draftCost = parseInt(scopeDraft.cost);
  const draftAvailability = combineAvailability(scopeDraft.availLetter, scopeDraft.availNumber);
  // Only gang type rows can be exclusive without an availability
  const scopeDraftValid = !!scopeDraft.scopeId && (openScopeSection?.kind === 'cost'
    ? draftCost >= 0
    : !!draftAvailability || scopeDraft.exclusive);

  // Modal closes the dialog itself unless this returns false.
  const handleAddScopeRow = (section: ScopeSection) => {
    if (scopeChips(section).some(chip => chip.id === scopeDraft.scopeId)) {
      toast.error(`This ${scopes[section.scope].noun.toLowerCase()} is already on the list`);
      return false;
    }
    if (section.kind === 'cost') {
      setGangCosts(prev => [...prev, {
        gang_type_id: null,
        gang_origin_id: null,
        [section.scope]: scopeDraft.scopeId,
        adjusted_cost: draftCost,
      }]);
    } else {
      setGangAvailabilities(prev => [...prev, {
        gang_type_id: null,
        gang_origin_id: null,
        gang_subtype_id: null,
        [section.scope]: scopeDraft.scopeId,
        availability: draftAvailability,
        exclusive: scopeDraft.exclusive,
      }]);
    }
  };

  // A grant needs a fighter, and a scope the quick-add can't already give.
  // A deny needs no fighter, but an all-null one would strip it everywhere.
  const isGrantDraftValid = (grant: FighterTypeGrant) => {
    const hasFighter = !!(grant.fighter_type_id || grant.fighter_subtype || grant.fighter_specialisation_id);
    const hasScope = !!(grant.gang_type_id || grant.gang_origin_id || grant.gang_subtype_id
      || grant.fighter_subtype || grant.fighter_specialisation_id);
    return grant.excluded ? hasFighter || hasScope : hasFighter && hasScope;
  };

  // Modal closes the dialog itself unless this returns false.
  const handleAddGrant = (grant: FighterTypeGrant) => {
    if (fighterTypeGrants.some(other => grantKey(other) === grantKey(grant))) {
      toast.error('That combination is already on the list');
      return false;
    }
    setFighterTypeGrants([...fighterTypeGrants, grant]);
  };

  const missingRequired =
    !editionId ||
    !equipmentName.trim() ||
    !cost ||
    !equipmentCategory ||
    !equipmentType ||
    (equipmentType === 'weapon' && weaponProfiles.some(profile => !profile.profile_name.trim()));

  // Resolves to whether Modal should close: after Add, but Edit stays open for more changes.
  const handleSubmit = async (): Promise<boolean> => {
    if (showTradePoints && !isValidTradePoints(tradePoints)) {
      toast.error("Trade Points must be a number or E");
      return false;
    }

    setIsSaving(true);
    try {
      // An option with no equipment picked can never be granted, and a blank id is not a uuid
      const grantOptions = grantsEquipment?.options.filter(option => option.equipment_id) ?? [];

      const response = await fetch(
        isEdit ? `/api/admin/equipment?id=${selectedEquipmentId}` : '/api/admin/equipment',
        {
          method: isEdit ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            equipment_name: equipmentName,
            // Hidden in N26, where a stored value is kept
            availability: showAvailability
              ? combineAvailability(availLetter, availNumber)
              : equipmentDetails?.availability ?? 'C',
            cost: parseInt(cost),
            trade_points: showTradePoints ? tradePoints : '0',
            equipment_category_id: equipmentCategory,
            equipment_type: equipmentType,
            edition_id: editionId,
            ...flags,
            grants_equipment: grantsEquipment && grantOptions.length > 0
              ? { ...grantsEquipment, options: grantOptions }
              : null,
            weapon_profiles: weaponProfiles,
            gang_costs: gangCosts,
            gang_availabilities: showAvailability ? gangAvailabilities : [],
            count_limits: countLimits,
            trading_post_ids: tradingPostIds,
            fighter_type_grants: fighterTypeGrants,
            fighter_effects: fighterEffects,
          }),
        }
      );

      if (!response.ok) {
        throw new Error('Failed to save equipment');
      }

      toast.success(isEdit ? 'Equipment updated successfully' : 'Equipment created successfully');

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin-equipment-list'] }),
        queryClient.invalidateQueries({ queryKey: ['admin-equipment-slim'] }),
        queryClient.invalidateQueries({ queryKey: ['admin-equipment-details'] }),
        queryClient.invalidateQueries({ queryKey: ['admin-weapons'] }),
      ]);
      return !isEdit;
    } catch (error) {
      console.error('Error saving equipment:', error);
      toast.error(isEdit ? 'Failed to update equipment' : 'Failed to create equipment');
      return false;
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Modal
      title={isEdit ? 'Edit Equipment' : 'Add Equipment'}
      helper="Fields marked with * are required."
      width="4xl"
      onClose={onClose}
      onConfirm={handleSubmit}
      confirmText={isEdit
        ? (isSaving ? 'Updating...' : 'Update Equipment')
        : (isSaving ? 'Creating...' : 'Create Equipment')}
      confirmDisabled={!showForm || missingRequired}
    >
      {/* Every control inside is disabled while a save runs */}
      <fieldset disabled={isSaving} className="min-w-0 grid grid-cols-3 gap-4">
        <div className="col-span-3">
          <EditionSelect value={editionId} onChange={handleEditionChange} defaultToCurrent />
        </div>

        {isEdit && (
          <>
            <div className="col-span-3">
              <label className="block text-sm font-medium text-muted-foreground mb-1">
                Select Category *
              </label>
              <select
                value={categoryFilter}
                onChange={(e) => {
                  setCategoryFilter(e.target.value);
                  pickEquipment('');
                }}
                className="w-full p-2 border rounded-md"
              >
                <option value="">Select a category</option>
                {filteredCategories.map((category) => (
                  <option key={category.id} value={category.category_name}>
                    {category.category_name}
                  </option>
                ))}
              </select>
            </div>

            <div className="col-span-3 mb-4 border-b pb-6">
              <label className="block text-sm font-medium text-muted-foreground mb-1">
                Select Equipment to Edit *
              </label>
              <select
                value={selectedEquipmentId}
                onChange={(e) => pickEquipment(e.target.value)}
                className={`w-full p-2 border rounded-md ${!categoryFilter ? 'bg-muted cursor-not-allowed' : ''}`}
                disabled={!categoryFilter}
              >
                <option value="">Select equipment</option>
                {inEdition(equipmentList, editionId).map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.equipment_name}
                  </option>
                ))}
              </select>
            </div>
          </>
        )}

        {showForm && (
          <>
            <div>
              <label className="block text-sm font-medium text-muted-foreground mb-1">
                Equipment Name *
              </label>
              <Input
                type="text"
                value={equipmentName}
                onChange={(e) => setEquipmentName(e.target.value)}
                placeholder="E.g. Bolt pistol, Combat knife"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-muted-foreground mb-1">
                Equipment Category *
              </label>
              <select
                value={equipmentCategory}
                onChange={(e) => setEquipmentCategory(e.target.value)}
                className="w-full p-2 border rounded-md"
              >
                <option value="">Select category</option>
                {filteredCategories.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.category_name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-sm font-medium text-muted-foreground mb-1">
                Equipment Type *
              </label>
              <select
                value={equipmentType}
                onChange={(e) => {
                  setEquipmentType(e.target.value as EquipmentType | '');
                  // These are hidden for vehicle upgrades, but would still be saved
                  if (e.target.value === 'vehicle_upgrade') {
                    setFlags(prev => ({ ...prev, core_equipment: false }));
                    setGrantsEquipment(null);
                    setGangCosts([]);
                    setGangAvailabilities([]);
                    setFighterTypeGrants([]);
                  }
                }}
                className="w-full p-2 border rounded-md"
              >
                <option value="">Select equipment type</option>
                {EQUIPMENT_TYPES.map((type) => (
                  <option key={type.value} value={type.value}>{type.label}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-sm font-medium text-muted-foreground mb-1">
                Cost (TP default) *
              </label>
              <Input
                type="number"
                value={cost}
                onChange={(e) => setCost(e.target.value)}
                placeholder="E.g. 130"
              />
            </div>

            {showAvailability ? (
              <AvailabilityPicker
                label="Availability (TP default) *"
                letter={availLetter}
                number={availNumber}
                onLetterChange={setAvailLetter}
                onNumberChange={setAvailNumber}
              />
            ) : (
              <div>
                <label className="block text-sm font-medium text-muted-foreground mb-1">
                  Trade Points *
                </label>
                <Input
                  type="text"
                  value={tradePoints}
                  onChange={(e) => setTradePoints(e.target.value)}
                  placeholder="2 or E"
                />
              </div>
            )}

            {FLAGS.filter(flag => flag.key !== 'core_equipment' || equipmentType !== 'vehicle_upgrade').map((flag) => (
              <label key={flag.key} className="flex items-start space-x-2">
                <Checkbox
                  checked={flags[flag.key]}
                  onCheckedChange={(checked) => setFlags(prev => ({ ...prev, [flag.key]: checked === true }))}
                  className="mt-1"
                />
                <div>
                  <span className="text-sm font-medium text-muted-foreground">{flag.label}</span>
                  <p className="text-sm text-muted-foreground mt-1">{flag.description}</p>
                </div>
              </label>
            ))}

            {equipmentType !== 'vehicle_upgrade' && (
              <>
                <div className="col-span-3">
                  <label className="block text-sm font-medium text-muted-foreground mb-2">
                    Grants Equipment
                  </label>
                  <p className="text-sm text-muted-foreground mb-3">
                    Configure equipment automatically granted or selectable when this item is purchased.
                  </p>

                  <div className="mb-4">
                    <label className="block text-sm font-medium text-muted-foreground mb-1">
                      Selection Type
                    </label>
                    <select
                      value={grantsEquipment?.selection_type || ''}
                      onChange={(e) => {
                        const value = e.target.value as '' | EquipmentGrants['selection_type'];
                        setGrantsEquipment(value ? {
                          selection_type: value,
                          max_selections: value === 'multiple_select' ? 2 : undefined,
                          options: grantsEquipment?.options || []
                        } : null);
                      }}
                      className="w-full p-2 border rounded-md max-w-xs"
                    >
                      <option value="">None</option>
                      <option value="fixed">Fixed (auto-granted)</option>
                      <option value="single_select">Single Select (user picks one)</option>
                      <option value="multiple_select">Multiple Select (user picks several)</option>
                    </select>
                  </div>

                  {grantsEquipment?.selection_type === 'multiple_select' && (
                    <div className="mb-4">
                      <label className="block text-sm font-medium text-muted-foreground mb-1">
                        Max Selections
                      </label>
                      <Input
                        type="number"
                        min="1"
                        value={grantsEquipment.max_selections || ''}
                        onChange={(e) => setGrantsEquipment({
                          ...grantsEquipment,
                          max_selections: parseInt(e.target.value) || undefined
                        })}
                        className="w-24"
                        placeholder="e.g. 2"
                      />
                    </div>
                  )}

                  {grantsEquipment && (
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <label className="block text-sm font-medium text-muted-foreground">
                          Equipment Options
                        </label>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setGrantsEquipment({
                            ...grantsEquipment,
                            options: [...grantsEquipment.options, { equipment_id: '', additional_cost: 0 }]
                          })}
                        >
                          Add Option
                        </Button>
                      </div>

                      {grantsEquipment.options.length === 0 && (
                        <p className="text-sm text-muted-foreground italic">
                          No equipment options configured. Click &quot;Add Option&quot; to add one.
                        </p>
                      )}

                      {grantsEquipment.options.map((option, index) => (
                        <div key={index} className="flex flex-col sm:flex-row sm:items-center gap-2 p-2 bg-card rounded-sm border">
                          <select
                            value={option.equipment_id}
                            onChange={(e) => updateGrantOption(index, { equipment_id: e.target.value })}
                            className="flex-1 min-w-0 p-2 border rounded-md"
                          >
                            <option value="">Select equipment...</option>
                            {inEdition(allEquipment, editionId)
                              .filter(item => item.id !== selectedEquipmentId)
                              .map((item) => (
                                <option key={item.id} value={item.id}>
                                  {item.equipment_name}
                                </option>
                              ))}
                          </select>
                          <div className="flex items-center gap-2">
                            <div className="flex items-center gap-1">
                              <span className="text-sm text-muted-foreground">Cost:</span>
                              <Input
                                type="number"
                                value={option.additional_cost}
                                onChange={(e) => updateGrantOption(index, { additional_cost: parseInt(e.target.value) || 0 })}
                                className="w-24"
                                placeholder="E.g. 130"
                              />
                            </div>
                            <button
                              type="button"
                              onClick={() => setGrantsEquipment({
                                ...grantsEquipment,
                                options: grantsEquipment.options.filter((_, i) => i !== index)
                              })}
                              className="hover:text-red-500 focus:outline-hidden p-1"
                            >
                              <HiX className="h-4 w-4" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="col-span-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  {SCOPE_SECTIONS.filter(section => showAvailability || section.kind === 'cost').map((section) => {
                    const chips = scopeChips(section);
                    return (
                      <div key={`${section.kind}-${section.scope}`}>
                        <label className="block text-sm font-medium text-muted-foreground mb-1">
                          {scopeTitle(section)}
                        </label>
                        <Button
                          type="button"
                          onClick={() => setOpenScopeSection(section)}
                          variant="outline"
                          size="sm"
                          className="mb-2"
                          disabled={scopes[section.scope].isEmpty}
                        >
                          {scopes[section.scope].addLabel}
                        </Button>

                        {chips.length > 0 && (
                          <div className="flex flex-wrap gap-2">
                            {chips.map((chip) => (
                              <div
                                key={chip.id}
                                className="flex items-center gap-1 px-2 py-1 rounded-full text-sm bg-muted"
                              >
                                <span>{chip.label}</span>
                                <button
                                  type="button"
                                  onClick={chip.remove}
                                  className="hover:text-red-500 focus:outline-hidden"
                                >
                                  <HiX className="h-4 w-4" />
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {openScopeSection && (
                    <Modal
                      title={scopeTitle(openScopeSection)}
                      helper={`Select a ${scopes[openScopeSection.scope].noun.toLowerCase()} and enter ${
                        openScopeSection.kind === 'cost' ? 'the adjusted cost' : 'an availability value'
                      }`}
                      onClose={closeScopeDialog}
                      onConfirm={() => handleAddScopeRow(openScopeSection)}
                      confirmText="Save"
                      confirmDisabled={!scopeDraftValid}
                      width="sm"
                    >
                      <div className="space-y-4">
                        <div>
                          <label className="block text-sm font-medium mb-1">{scopes[openScopeSection.scope].selectLabel}</label>
                          <select
                            value={scopeDraft.scopeId}
                            onChange={(e) => setScopeDraft(prev => ({ ...prev, scopeId: e.target.value }))}
                            className="w-full p-2 border rounded-md"
                          >
                            <option value="">Select a {scopes[openScopeSection.scope].selectLabel}</option>
                            {scopes[openScopeSection.scope].options}
                          </select>
                        </div>

                        {openScopeSection.kind === 'cost' ? (
                          <div>
                            <label className="block text-sm font-medium mb-1">Adjusted Cost</label>
                            <Input
                              type="number"
                              value={scopeDraft.cost}
                              onChange={(e) => setScopeDraft(prev => ({ ...prev, cost: e.target.value }))}
                              placeholder="E.g. 120"
                              min="0"
                            />
                          </div>
                        ) : (
                          <AvailabilityPicker
                            label="Availability"
                            letter={scopeDraft.availLetter}
                            number={scopeDraft.availNumber}
                            onLetterChange={(availLetter) => setScopeDraft(prev => ({ ...prev, availLetter }))}
                            onNumberChange={(availNumber) => setScopeDraft(prev => ({ ...prev, availNumber }))}
                            allowEmpty
                          />
                        )}

                        {openScopeSection.kind === 'availability' && openScopeSection.scope === 'gang_type_id' && (
                          <label className="flex items-start space-x-2">
                            <Checkbox
                              checked={scopeDraft.exclusive}
                              onCheckedChange={(checked) => setScopeDraft(prev => ({ ...prev, exclusive: checked === true }))}
                              className="mt-1"
                            />
                            <div>
                              <span className="text-sm font-medium text-muted-foreground">Available only to this gang</span>
                              <p className="text-sm text-muted-foreground mt-1">
                                Limits this item&apos;s Trading Post visibility to only the gangs flagged here. Flag several gangs to make it available to each of them.
                              </p>
                            </div>
                          </label>
                        )}
                      </div>
                    </Modal>
                  )}
                </div>

                <div className="col-span-3">
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Fighter Types with this Equipment
                  </label>
                  <Button
                    type="button"
                    onClick={() => setGrantDraft(EMPTY_GRANT)}
                    variant="outline"
                    size="sm"
                    className="mb-2"
                  >
                    Add Scoped
                  </Button>
                  <select
                    value=""
                    onChange={(e) => setFighterTypeGrants([...fighterTypeGrants, { ...EMPTY_GRANT, fighter_type_id: e.target.value }])}
                    className="w-full p-2 border rounded-md"
                  >
                    <option value="">Select fighter type to add</option>
                    {fighterTypeOptions
                      .filter(option => !fighterTypeGrants.some(
                        grant => grantKey(grant) === grantKey({ ...EMPTY_GRANT, fighter_type_id: option.id })
                      ))
                      .map((option) => (
                        <option key={option.id} value={option.id}>{option.label}</option>
                      ))}
                  </select>

                  <div className="mt-2 flex flex-wrap gap-2">
                    {fighterTypeGrants.map((grant) => {
                      const ft = fighterTypes.find(f => f.id === grant.fighter_type_id);
                      const fighter = ft
                        ? fighterTypeLabel(ft, editionSlugOf(editions, ft.edition_id))
                        : grant.fighter_type_id ? '…' : 'Any fighter type';
                      const scope = [
                        formatGangScope(grant, { gangTypes, origins: gangOrigins, subtypes: gangSubtypes }),
                        grant.fighter_subtype && `Subtype: ${grant.fighter_subtype}`,
                        grant.fighter_specialisation_id
                          && `Specialisation: ${specialisations.find(sp => sp.id === grant.fighter_specialisation_id)?.specialisation_name ?? '…'}`
                      ].filter(Boolean).join(', ');

                      return (
                        <div
                          key={grantKey(grant)}
                          className="flex items-center gap-1 px-2 py-1 rounded-full text-sm bg-muted"
                        >
                          <span>{grant.excluded && 'Deny: '}{fighter}{scope && ` — ${scope}`}</span>
                          <button
                            type="button"
                            onClick={() => setFighterTypeGrants(fighterTypeGrants.filter(other => other !== grant))}
                            className="hover:text-red-500 focus:outline-hidden"
                          >
                            <HiX className="h-4 w-4" />
                          </button>
                        </div>
                      );
                    })}
                  </div>

                  {grantDraft && (
                    <Modal
                      title="Scoped Equipment List Entry"
                      helper="Narrow a grant or deny to a gang and/or a fighter subtype or specialisation. Leave Fighter Type as Any for a rule that follows the fighter whatever its type, e.g. Gang Type + Specialisation."
                      onClose={() => setGrantDraft(null)}
                      onConfirm={() => handleAddGrant(grantDraft)}
                      confirmText="Save"
                      confirmDisabled={!isGrantDraftValid(grantDraft)}
                      width="sm"
                    >
                      <div className="space-y-4">
                        <div>
                          <label className="block text-sm font-medium mb-1">Fighter Type</label>
                          <select
                            value={grantDraft.fighter_type_id ?? ''}
                            onChange={(e) => setGrantDraft({ ...grantDraft, fighter_type_id: e.target.value || null })}
                            className="w-full p-2 border rounded-md"
                          >
                            <option value="">Any Fighter Type</option>
                            {fighterTypeOptions.map((option) => (
                              <option key={option.id} value={option.id}>{option.label}</option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <label className="block text-sm font-medium mb-1">Fighter Subtype</label>
                          <select
                            value={grantDraft.fighter_subtype ?? ''}
                            onChange={(e) => setGrantDraft({ ...grantDraft, fighter_subtype: e.target.value || null })}
                            className="w-full p-2 border rounded-md"
                          >
                            <option value="">Any Fighter Subtype</option>
                            {/* Stored on the grant by name, but the names are per edition */}
                            {[...inEdition(fighterSubtypes, editionId)]
                              .sort((a, b) =>
                                getFighterSubtypeSortRank([a.subtype_name], editionSlugOf(editions, a.edition_id))
                                - getFighterSubtypeSortRank([b.subtype_name], editionSlugOf(editions, b.edition_id))
                              )
                              .map((subtype) => (
                                <option key={subtype.id} value={subtype.subtype_name}>
                                  {subtype.subtype_name}
                                </option>
                              ))}
                          </select>
                        </div>

                        <div>
                          <label className="block text-sm font-medium mb-1">Specialisation</label>
                          <select
                            value={grantDraft.fighter_specialisation_id ?? ''}
                            onChange={(e) => setGrantDraft({ ...grantDraft, fighter_specialisation_id: e.target.value || null })}
                            className="w-full p-2 border rounded-md"
                          >
                            <option value="">Any Specialisation</option>
                            {specialisations.map((specialisation) => (
                              <option key={specialisation.id} value={specialisation.id}>
                                {specialisation.specialisation_name}
                              </option>
                            ))}
                          </select>
                        </div>

                        <GangScopeSelects
                          gangTypes={filteredGangTypes}
                          origins={filteredGangOrigins}
                          subtypes={filteredGangSubtypes}
                          editionSlug={editionSlug}
                          gangTypeId={grantDraft.gang_type_id ?? ''}
                          onGangTypeChange={(id) => setGrantDraft({ ...grantDraft, gang_type_id: id || null })}
                          gangOriginId={grantDraft.gang_origin_id ?? ''}
                          onGangOriginChange={(id) => setGrantDraft({ ...grantDraft, gang_origin_id: id || null })}
                          gangSubtypeId={grantDraft.gang_subtype_id ?? ''}
                          onGangSubtypeChange={(id) => setGrantDraft({ ...grantDraft, gang_subtype_id: id || null })}
                        />

                        <label className="flex items-start space-x-2">
                          <Checkbox
                            checked={grantDraft.excluded}
                            onCheckedChange={(checked) => setGrantDraft({ ...grantDraft, excluded: checked === true })}
                            className="mt-1"
                          />
                          <div>
                            <span className="text-sm font-medium text-muted-foreground">Deny</span>
                            <p className="text-sm text-muted-foreground mt-1">
                              Removes this item from the Equipment List of matching fighters instead
                              of granting it, overriding any other row that grants it. Equipment List
                              only — it does not gate Trading Post access.
                            </p>
                          </div>
                        </label>
                      </div>
                    </Modal>
                  )}
                </div>
              </>
            )}

            <CountLimitsEditor
              limits={countLimits}
              onChange={setCountLimits}
              disabled={false}
              helper="How many of this item a gang may have. Leave the scope on Any for every gang; the most specific matching limit wins."
              labelLists={{ gangTypes, origins: gangOrigins, subtypes: gangSubtypes }}
              selectLists={{ gangTypes: filteredGangTypes, origins: filteredGangOrigins, subtypes: filteredGangSubtypes, editionSlug }}
              fighterTypeOptions={fighterTypeOptions}
            />

            <AdminTradingPost
              selectedTradingPosts={tradingPostIds}
              setSelectedTradingPosts={setTradingPostIds}
              tradingPostTypes={tradingPostTypes}
              editionId={editionId}
            />

            <div className="col-span-3">
              <AdminFighterEffects
                equipmentId={selectedEquipmentId || undefined}
                editionId={editionId}
                fighterEffects={fighterEffects}
                fighterEffectCategories={effectCategories}
                onChange={setFighterEffects}
              />
            </div>

            {equipmentType === 'weapon' && (
              <div className="col-span-3 space-y-4">
                <div className="flex justify-between items-center sticky -top-4 bg-card py-2">
                  <h4 className="text-lg font-semibold">Weapon Profiles</h4>
                  <Button
                    type="button"
                    onClick={() => setWeaponProfiles(prev => [...prev, emptyWeaponProfile(prev.length + 1)])}
                    variant="outline"
                    size="sm"
                  >
                    Add Profile
                  </Button>
                </div>

                <div className="space-y-4 rounded-lg border border-border p-4">
                  {weaponProfiles.map((profile, index) => (
                    <div key={index} className="border p-4 rounded-lg space-y-4 bg-card">
                      <div className="flex justify-between items-center">
                        <h5 className="font-medium">Profile {index + 1}</h5>
                        {index > 0 && (
                          <Button
                            type="button"
                            variant="destructive"
                            className="h-8 w-8 p-0"
                            onClick={() => setWeaponProfiles(prev => prev.filter((_, i) => i !== index))}
                          >
                            <LuTrash2 className="h-4 w-4" />
                          </Button>
                        )}
                      </div>

                      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 md:gap-4">
                        <div className="col-span-2">
                          <label className="block text-sm font-medium text-muted-foreground mb-1">
                            Profile Name *
                          </label>
                          <Input
                            value={profile.profile_name}
                            onChange={(e) => handleProfileChange(index, 'profile_name', e.target.value)}
                            placeholder="e.g. Standard, Rapid Fire"
                          />
                        </div>
                        <div>
                          <label className="block text-sm font-medium text-muted-foreground mb-1">
                            Sort Order
                          </label>
                          <Input
                            type="text"
                            inputMode="numeric"
                            pattern="[0-9]*"
                            value={profile.sort_order || ''}
                            onChange={(e) => {
                              const value = e.target.value.replace(/[^0-9]/g, '');
                              handleProfileChange(index, 'sort_order', parseInt(value) || 0);
                            }}
                            placeholder="#"
                          />
                        </div>
                      </div>

                      <div>
                        <label className="block text-sm font-medium text-muted-foreground mb-1">
                          Weapon Group
                        </label>
                        <p className="text-sm text-muted-foreground mt-1">
                          Attach this profile to an existing weapon, or leave it as is to use with this weapon.
                        </p>
                        <select
                          value={profile.weapon_group_id || ''}
                          onChange={(e) => handleProfileChange(index, 'weapon_group_id', e.target.value)}
                          className="w-full p-2 border rounded-md"
                        >
                          <option value="">Use This Weapon (Default)</option>
                          {inEdition(weapons, editionId)
                            .filter(weapon => weapon.id !== selectedEquipmentId)
                            .map((weapon) => (
                              <option key={weapon.id} value={weapon.id}>
                                {weapon.equipment_name}
                              </option>
                            ))}
                        </select>
                      </div>

                      <WeaponProfileFields
                        profile={profile}
                        index={index}
                        onChange={handleProfileChange}
                        usesLethality={usesLethality}
                      />

                      <div>
                        <label className="block text-sm font-medium text-muted-foreground mb-1">
                          Traits
                        </label>
                        <Input
                          value={profile.traits}
                          onChange={(e) => handleProfileChange(index, 'traits', e.target.value)}
                          placeholder="Comma-separated list of traits"
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </fieldset>
    </Modal>
  );
}
