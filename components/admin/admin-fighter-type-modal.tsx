'use client';

import { useState, useRef, useMemo, useTransition } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { toast } from 'sonner';
import { HiX } from "react-icons/hi";
import { LuTrash2 } from "react-icons/lu";
import { FighterType } from "@/types/fighter";
import { GangType } from "@/types/gang";
import { Equipment } from '@/types/equipment';
import { getSkillSetGroupLabel, getSkillSetRank } from "@/utils/skillSetRank";
import { compareEquipmentCategories } from "@/utils/getEquipmentCategoryRank";
import { AdminFighterEquipmentSelection, EquipmentSelection, guiToDataModel, dataModelToGui } from "@/components/admin/admin-fighter-equipment-selection";
import { CountLimitsEditor, GangScope, GangScopeSelects, formatGangScope, gangScopeKey } from "@/components/admin/gang-scope-options";
import { CountLimit, FighterTypeGrant } from "@/types/fighter-type";
import { EditionSelect, useEditions } from '@/components/edition-select';
import { hasAlignment, hasSaveCharacteristic, allowsMultipleSubtypes, hasStartingXp, hasVehicles } from '@/types/edition';
import { toggleFighterSubtype } from '@/utils/fighter-subtype-picker';
import { formatFighterSubtypeDisplay } from '@/utils/fighterSubtypeDisplay';
import Modal from '@/components/ui/modal';

interface EquipmentWithId extends Equipment {
  id: string;
  edition_id?: string | null;
}

interface AdminFighterTypeModalProps {
  mode: 'add' | 'edit';
  onClose: () => void;
}

interface FighterSubtype {
  id: string;
  subtype_name: string;
  edition_id?: string | null;
}

interface SkillType {
  id: string;
  skill_type: string;
  edition_id?: string | null;
}

interface Skill {
  id: string;
  skill_name: string;
  skill_type_id: string;
}

interface Specialisation {
  id: string;
  specialisation_name: string;
}

interface FighterTypeCombo {
  type: string;
  subtype: string;
  gang_type_id: string;
}

/** One row of a fighter type family, labelled by its variant, its specialisation, or neither. */
interface VariantOption {
  id: string;
  label: string;
}

interface FighterTypeGangCost {
  gang_type_id: string;
  adjusted_cost: number;
  gang_affiliation_id?: string | null;
}

interface GangAffiliation {
  id: string;
  name: string;
  edition_id?: string | null;
}

interface SkillAccess {
  skill_type_id: string;
  access_level: 'primary' | 'secondary' | 'allowed';
}

const NO_EQUIPMENT: EquipmentWithId[] = [];
const NO_SKILLS: Skill[] = [];

// Bs is required for every fighter, Sv never; the rest only when the fighter isn't Crew.
const STATS = [
  { key: 'movement', label: 'M' },
  { key: 'weapon_skill', label: 'WS' },
  { key: 'ballistic_skill', label: 'BS' },
  { key: 'strength', label: 'S' },
  { key: 'toughness', label: 'T' },
  { key: 'wounds', label: 'W' },
  { key: 'initiative', label: 'I' },
  { key: 'attacks', label: 'A' },
  { key: 'save', label: 'Sv' },
  { key: 'leadership', label: 'Ld' },
  { key: 'cool', label: 'Cl' },
  { key: 'willpower', label: 'Wil' },
  { key: 'intelligence', label: 'Int' },
] as const;
type StatKey = typeof STATS[number]['key'];
const EMPTY_STATS = Object.fromEntries(STATS.map(stat => [stat.key, ''])) as Record<StatKey, string>;

const FLAGS = [
  { key: 'free_skill', label: 'Free Skill' },
  { key: 'is_gang_addition', label: 'Gang Addition' },
  { key: 'is_dramatis_personae', label: 'Dramatis Personae' },
  { key: 'is_spyrer', label: 'Spyrer' },
  { key: 'is_vehicle', label: 'Vehicle' },
] as const;
type FlagKey = typeof FLAGS[number]['key'];
const NO_FLAGS = Object.fromEntries(FLAGS.map(flag => [flag.key, false])) as Record<FlagKey, boolean>;

/**
 * Renders a fighter type's subtypes as the single string that identifies it in
 * the "Select Fighter Type" dropdown. Combos are packed into a
 * `type|subtype|gang_type_id` string, and "|" never appears in a subtype name, so
 * joining on ", " keeps the combo parseable while distinguishing fighter types
 * that share a first subtype but differ later in the list.
 */
function formatFighterSubtypes(fighterSubtypes?: string[] | null): string {
  return (fighterSubtypes ?? []).join(', ');
}

const toNumber = (value: string) => value === '' ? null : parseInt(value);

// Omits excluded, as fighter_type_availability_scope_uidx does, so a grant and a deny for one
// scope collide.
const availabilityKey = (rule: FighterTypeGrant) =>
  `${rule.fighter_type_id ?? ''}|${rule.fighter_subtype ?? ''}|${gangScopeKey(rule)}`;

/**
 * Add and Edit Fighter Type. Edit first picks an existing fighter type and
 * loads it into the form; Add starts from a blank form. Both save every field.
 */
export function AdminFighterTypeModal({ mode, onClose }: AdminFighterTypeModalProps) {
  const isEdit = mode === 'edit';
  const queryClient = useQueryClient();
  const [, startTransition] = useTransition();

  const [editionId, setEditionId] = useState('');
  // Add: the new fighter type's gang type. Edit: the filter for the fighter type picker.
  const [gangTypeId, setGangTypeId] = useState('');
  const [selectedFighterTypeCombo, setSelectedFighterTypeCombo] = useState('');
  const [variantOptions, setVariantOptions] = useState<VariantOption[]>([]);
  // The fighter type being edited; empty when adding
  const [selectedFighterTypeId, setSelectedFighterTypeId] = useState('');
  const [isFetchingDetails, setIsFetchingDetails] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  // Bumped on every type/variant selection so an in-flight details fetch cannot
  // apply after the admin has already moved on.
  const fetchGenerationRef = useRef(0);

  const [fighterType, setFighterType] = useState('');
  const [variantName, setVariantName] = useState('');
  const [specialisationCatalogId, setSpecialisationCatalogId] = useState('');
  const [baseCost, setBaseCost] = useState('');
  const [delegationCost, setDelegationCost] = useState('');
  const [startingXp, setStartingXp] = useState('');
  const [alignment, setAlignment] = useState('');
  const [selectedFighterSubtypes, setSelectedFighterSubtypes] = useState<string[]>([]);
  const [stats, setStats] = useState(EMPTY_STATS);
  const [flags, setFlags] = useState(NO_FLAGS);
  const [specialRules, setSpecialRules] = useState<string[]>([]);
  const [newSpecialRule, setNewSpecialRule] = useState('');

  const [selectedSkillType, setSelectedSkillType] = useState('');
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [skillAccess, setSkillAccess] = useState<SkillAccess[]>([]);
  const [skillTypeToAdd, setSkillTypeToAdd] = useState('');

  const [selectedEquipment, setSelectedEquipment] = useState<string[]>([]);
  const [equipmentListSelections, setEquipmentListSelections] = useState<string[]>([]);
  const [equipmentDiscounts, setEquipmentDiscounts] = useState<{
    equipment_id: string;
    adjusted_cost: number;
  }[]>([]);
  const [selectedAdjustedCostEquipment, setSelectedAdjustedCostEquipment] = useState('');
  const [adjustedCostAmount, setAdjustedCostAmount] = useState('');
  const [showAdjustedCostDialog, setShowAdjustedCostDialog] = useState(false);
  const [equipmentSelection, setEquipmentSelection] = useState<EquipmentSelection>({});

  const [gangTypeCosts, setGangTypeCosts] = useState<FighterTypeGangCost[]>([]);
  const [showGangCostDialog, setShowGangCostDialog] = useState(false);
  const [selectedGangTypeForCost, setSelectedGangTypeForCost] = useState('');
  const [selectedGangAffiliationForCost, setSelectedGangAffiliationForCost] = useState('');
  const [gangAdjustedCost, setGangAdjustedCost] = useState('');

  // Edit: null until the fighter type's rules have loaded, so a failed load submits no key and
  // the save leaves the existing rows alone rather than deleting them. Add: nothing to load.
  const [availability, setAvailability] = useState<FighterTypeGrant[] | null>(isEdit ? null : []);
  // The subtypes as stored, which is what the save scopes blanket rules to. Kept apart from
  // selectedFighterSubtypes so a subtype ticked but not yet saved cannot be given a rule.
  const [savedFighterSubtypes, setSavedFighterSubtypes] = useState<string[]>([]);
  const [showAvailabilityDialog, setShowAvailabilityDialog] = useState(false);
  const [ruleTarget, setRuleTarget] = useState<'type' | 'subtype'>('type');
  const [ruleFighterSubtype, setRuleFighterSubtype] = useState('');
  const [ruleGangType, setRuleGangType] = useState('');
  const [ruleGangOrigin, setRuleGangOrigin] = useState('');
  const [ruleGangSubtype, setRuleGangSubtype] = useState('');
  const [ruleExcluded, setRuleExcluded] = useState(false);

  // Like availability: null until loaded, so a failed load leaves the stored limits alone.
  const [countLimits, setCountLimits] = useState<CountLimit[] | null>(isEdit ? null : []);

  const { data: skillTypes = [] } = useQuery<SkillType[]>({
    queryKey: ['admin-skill-types'],
    queryFn: async () => {
      const response = await fetch('/api/admin/skill-types');
      if (!response.ok) throw new Error('Failed to fetch skill sets');
      return response.json();
    },
    staleTime: 5 * 60 * 1000,
  });

  // Same request and key as the other admin fighter and vehicle type editors
  const { data: equipment = NO_EQUIPMENT, isSuccess: equipmentLoaded } = useQuery<EquipmentWithId[]>({
    queryKey: ['admin-equipment-list'],
    queryFn: async () => {
      const response = await fetch('/api/admin/equipment');
      if (!response.ok) throw new Error('Failed to fetch equipment');
      return response.json();
    },
    staleTime: 5 * 60 * 1000,
    meta: { errorMessage: 'Failed to load equipment' },
  });

  const { data: gangTypes = [] } = useQuery<GangType[]>({
    queryKey: ['admin-gang-types'],
    queryFn: async () => {
      const response = await fetch('/api/admin/gang-types');
      if (!response.ok) throw new Error('Failed to fetch gang types');
      return response.json();
    },
    staleTime: 5 * 60 * 1000,
  });

  // Edition filters gang types, fighter subtypes, equipment, and skill sets;
  // the fighter type's edition is still derived server-side from its gang type
  const { data: editions = [] } = useEditions();
  const editionSlug = editions.find(edition => edition.id === editionId)?.slug;
  const showSave = hasSaveCharacteristic(editionSlug);
  const allowMultipleSubtypes = allowsMultipleSubtypes(editionSlug);
  const showStartingXp = hasStartingXp(editionSlug);
  const showAlignment = hasAlignment(editionSlug);

  const showForm = !isEdit || (!!selectedFighterTypeId && !isFetchingDetails);

  const { data: gangAffiliations = [] } = useQuery<GangAffiliation[]>({
    queryKey: ['admin-lineages', 'affiliation'],
    queryFn: async () => {
      const response = await fetch('/api/admin/gang-lineages?type=affiliation');
      if (!response.ok) throw new Error('Failed to fetch gang affiliations');
      return response.json();
    },
    enabled: showForm,
    staleTime: 5 * 60 * 1000,
  });

  const { data: fighterSubtypes = [] } = useQuery<FighterSubtype[]>({
    queryKey: ['admin-fighter-subtypes'],
    queryFn: async () => {
      const response = await fetch('/api/admin/fighter-subtypes');
      if (!response.ok) throw new Error('Failed to fetch fighter subtypes');
      return response.json();
    },
    staleTime: 5 * 60 * 1000,
  });

  const { data: gangOriginList = [] } = useQuery<Array<{ id: string; origin_name: string; edition_id?: string | null }>>({
    queryKey: ['admin-gang-origins'],
    queryFn: async () => {
      const response = await fetch('/api/admin/gang-origins');
      if (!response.ok) throw new Error('Failed to fetch gang origins');
      return response.json();
    },
    // Also needed unopened, to label the availability rules
    enabled: showForm,
    staleTime: 5 * 60 * 1000,
  });

  const { data: gangSubtypeList = [] } = useQuery<Array<{ id: string; subtype: string; edition_id?: string | null }>>({
    queryKey: ['gang-subtype-types'],
    queryFn: async () => {
      const response = await fetch('/api/gang-subtype-types');
      if (!response.ok) throw new Error('Failed to fetch gang subtypes');
      return response.json();
    },
    enabled: showForm,
    staleTime: 5 * 60 * 1000,
  });

  const { data: fighterSpecialisations = [] } = useQuery<Specialisation[]>({
    queryKey: ['admin-fighter-specialisations'],
    queryFn: async () => {
      const response = await fetch('/api/admin/fighter-specialisations');
      if (!response.ok) throw new Error('Failed to fetch fighter specialisations');
      return response.json();
    },
    enabled: showForm,
    staleTime: 5 * 60 * 1000,
  });

  const filteredGangTypes = useMemo(
    () => editionId ? gangTypes.filter(type => type.edition_id === editionId) : gangTypes,
    [gangTypes, editionId]
  );

  // Origin and subtype names repeat across editions under different ids
  const filteredGangOrigins = useMemo(
    () => editionId ? gangOriginList.filter(origin => origin.edition_id === editionId) : gangOriginList,
    [gangOriginList, editionId]
  );

  const filteredGangSubtypes = useMemo(
    () => editionId ? gangSubtypeList.filter(subtype => subtype.edition_id === editionId) : gangSubtypeList,
    [gangSubtypeList, editionId]
  );

  // Every edition's names label a saved rule; a rule dialog offers only this edition's.
  const gangScopeLists = { gangTypes, origins: gangOriginList, subtypes: gangSubtypeList };
  const gangScopeSelectLists = {
    gangTypes: filteredGangTypes,
    origins: filteredGangOrigins,
    subtypes: filteredGangSubtypes,
    editionSlug,
  };

  const filteredGangAffiliations = useMemo(
    () => editionId ? gangAffiliations.filter(a => a.edition_id === editionId) : gangAffiliations,
    [gangAffiliations, editionId]
  );

  const filteredFighterSubtypes = useMemo(
    () => editionId ? fighterSubtypes.filter(fc => fc.edition_id === editionId) : fighterSubtypes,
    [fighterSubtypes, editionId]
  );

  const fighterSubtypesForDisplay = useMemo(
    () => [...filteredFighterSubtypes].sort((a, b) => a.subtype_name.localeCompare(b.subtype_name)),
    [filteredFighterSubtypes]
  );

  // A blanket subtype rule belongs to this screen only while the fighter type still carries that
  // subtype. Drop the rest rather than showing rules the save would reject.
  const availabilityRules = useMemo(
    () => (availability ?? []).filter(
      rule => !rule.fighter_subtype || selectedFighterSubtypes.includes(rule.fighter_subtype)
    ),
    [availability, selectedFighterSubtypes]
  );

  // Only subtypes already saved on this fighter type can carry a blanket rule
  const ruleSubtypeOptions = selectedFighterSubtypes.filter(subtype => savedFighterSubtypes.includes(subtype));

  const filteredSkillTypes = useMemo(
    () => editionId ? skillTypes.filter(type => type.edition_id === editionId) : skillTypes,
    [skillTypes, editionId]
  );

  const filteredEquipment = useMemo(
    () => editionId ? equipment.filter(item => item.edition_id === editionId) : equipment,
    [equipment, editionId]
  );

  // Not useMemo: the compiler can't prove getSkillSetRank's table unmutated, and memoizes this itself
  const skillSetRank = getSkillSetRank(editionSlug);
  const groupedSkillTypes = Object.entries(
    [...filteredSkillTypes]
      .sort((a, b) => {
        const rankA = skillSetRank[a.skill_type.toLowerCase()] ?? Infinity;
        const rankB = skillSetRank[b.skill_type.toLowerCase()] ?? Infinity;
        return rankA - rankB;
      })
      .reduce((groups, type) => {
        const rank = skillSetRank[type.skill_type.toLowerCase()] ?? Infinity;
        const groupLabel = getSkillSetGroupLabel(rank);

        if (!groups[groupLabel]) groups[groupLabel] = [];
        groups[groupLabel].push(type);
        return groups;
      }, {} as Record<string, SkillType[]>)
  );

  const { data: fighterTypes = [] } = useQuery<FighterType[]>({
    queryKey: ['admin-fighter-types', gangTypeId],
    queryFn: async () => {
      const response = await fetch(`/api/admin/fighter-types?gang_type_id=${gangTypeId}&filter_by_gang=true`);
      if (!response.ok) throw new Error('Failed to fetch fighter types');
      const data = await response.json();
      return Array.isArray(data) ? data : [];
    },
    enabled: isEdit && !!gangTypeId,
    staleTime: 5 * 60 * 1000,
  });

  const fighterTypeCombos = useMemo(() => {
    const uniqueCombinations: FighterTypeCombo[] = [];
    fighterTypes.forEach(fighter => {
      const subtypeLabel = formatFighterSubtypes(fighter.fighter_subtypes);
      const existingCombo = uniqueCombinations.find(
        combo => combo.type === fighter.fighter_type &&
                combo.subtype === subtypeLabel &&
                combo.gang_type_id === fighter.gang_type_id
      );
      if (!existingCombo) {
        uniqueCombinations.push({
          type: fighter.fighter_type,
          subtype: subtypeLabel,
          gang_type_id: fighter.gang_type_id
        });
      }
    });
    uniqueCombinations.sort((a, b) => {
      const typeCompare = a.type.localeCompare(b.type);
      if (typeCompare !== 0) return typeCompare;
      return a.subtype.localeCompare(b.subtype);
    });
    return uniqueCombinations;
  }, [fighterTypes]);

  // Same request and key as the Edit Skill modal
  const { data: skillsInSet = NO_SKILLS } = useQuery({
    queryKey: ['admin-skills', selectedSkillType, editionId],
    queryFn: async (): Promise<{ skills: Skill[] }> => {
      const params = new URLSearchParams({ skill_type_id: selectedSkillType });
      if (editionId) params.set('edition_id', editionId);
      const response = await fetch(`/api/admin/skills?${params}`);
      if (!response.ok) throw new Error('Failed to fetch skills');
      return response.json();
    },
    select: (data) => data.skills,
    enabled: !!selectedSkillType,
    staleTime: 5 * 60 * 1000,
    meta: { errorMessage: 'Failed to load skills' },
  });

  const availableSkills = useMemo(
    () => skillsInSet.filter(skill => !selectedSkills.includes(skill.id)),
    [skillsInSet, selectedSkills]
  );

  // Every skill, for the names of the selected ones. Same request and key as the
  // Fighter Effects editor without an edition.
  const { data: allSkills = NO_SKILLS, isSuccess: allSkillsLoaded } = useQuery<Skill[]>({
    queryKey: ['admin-skills', null],
    queryFn: async () => {
      const response = await fetch('/api/admin/skills');
      if (!response.ok) throw new Error('Failed to fetch skills');
      return response.json();
    },
    enabled: selectedSkills.length > 0,
    staleTime: 5 * 60 * 1000,
    meta: { errorMessage: 'Failed to load skills' },
  });
  // A skill just added from the open set may not be in allSkills yet
  const findSkill = (skillId: string) =>
    allSkills.find(skill => skill.id === skillId) ?? skillsInSet.find(skill => skill.id === skillId);

  const handleToggleFighterSubtype = (subtypeName: string, checked: boolean) => {
    setSelectedFighterSubtypes(
      toggleFighterSubtype(selectedFighterSubtypes, filteredFighterSubtypes, subtypeName, checked)
    );
  };

  // Forgets the fighter type picked for editing, so nothing from it can be saved against another
  const clearPickedFighterType = () => {
    fetchGenerationRef.current += 1;
    setIsFetchingDetails(false);
    setSelectedFighterTypeId('');
    setAvailability(null);
    setCountLimits(null);
    setSavedFighterSubtypes([]);
  };

  const handleGangTypeChange = (newGangTypeId: string) => {
    setGangTypeId(newGangTypeId);
    if (isEdit) {
      clearPickedFighterType();
      setSelectedFighterTypeCombo('');
      setVariantOptions([]);
    }
  };

  const handleEditionChange = (newEditionId: string) => {
    setEditionId(newEditionId);

    // Remove any selection that cannot be proved to belong to the newly selected
    // edition, once the skills are loaded to prove it
    if (allSkillsLoaded) {
      setSelectedSkills(prev => prev.filter(skillId => {
        const skill = findSkill(skillId);
        const skillType = skillTypes.find(type => type.id === skill?.skill_type_id);
        return !!skillType && (!newEditionId || skillType.edition_id === newEditionId);
      }));
    }

    const newEditionSlug = editions.find(edition => edition.id === newEditionId)?.slug;

    if (!hasVehicles(newEditionSlug)) {
      setFlags(prev => ({ ...prev, is_vehicle: false }));
    }

    if (!hasAlignment(newEditionSlug)) {
      setAlignment('');
    }

    const subtypesForEdition = newEditionId
      ? fighterSubtypes.filter(fc => fc.edition_id === newEditionId)
      : fighterSubtypes;
    const subtypeNames = new Set(subtypesForEdition.map(fc => fc.subtype_name));
    let nextSubtypes = selectedFighterSubtypes.filter(name => subtypeNames.has(name));
    // A single-subtype edition must not leave extra subtypes selected but hidden
    // behind the dropdown, where they would still be submitted
    if (!allowsMultipleSubtypes(newEditionSlug)) {
      nextSubtypes = nextSubtypes.slice(0, 1);
    }
    setSelectedFighterSubtypes(nextSubtypes);

    // Origin, subtype and gang type ids are per-edition, so one carried across stops matching
    // silently. Only drop a rule whose target is found in another edition — an id the lists
    // cannot account for yet is left alone rather than assumed foreign.
    if (newEditionId) {
      const fromAnotherEdition = (list: Array<{ id: string; edition_id?: string | null }>, id: string | null) => {
        const row = id ? list.find(candidate => candidate.id === id) : null;
        return !!row && row.edition_id !== newEditionId;
      };
      const fromAnotherEditionScope = (rule: GangScope) =>
        fromAnotherEdition(gangOriginList, rule.gang_origin_id)
        || fromAnotherEdition(gangSubtypeList, rule.gang_subtype_id)
        || fromAnotherEdition(
          gangTypes.map(type => ({ id: type.id, edition_id: type.edition_id })),
          rule.gang_type_id
        );
      setAvailability(prev => prev?.filter(rule => !fromAnotherEditionScope(rule)) ?? null);
      setCountLimits(prev => prev?.filter(limit => !fromAnotherEditionScope(limit)) ?? null);
    }

    if (newEditionId && gangTypeId) {
      const gangType = gangTypes.find(type => type.id === gangTypeId);
      if (gangType && gangType.edition_id !== newEditionId) {
        handleGangTypeChange('');
      }
    }

    // Pruning against an unloaded list would drop every equipment selection
    if (equipmentLoaded) {
      const equipmentIds = new Set(
        (newEditionId
          ? equipment.filter(item => item.edition_id === newEditionId)
          : equipment
        ).map(item => item.id)
      );
      setSelectedEquipment(prev => prev.filter(id => equipmentIds.has(id)));
      setEquipmentListSelections(prev => prev.filter(id => equipmentIds.has(id)));
      setEquipmentDiscounts(prev => prev.filter(d => equipmentIds.has(d.equipment_id)));
      if (selectedAdjustedCostEquipment && !equipmentIds.has(selectedAdjustedCostEquipment)) {
        setSelectedAdjustedCostEquipment('');
      }
    }

    if (selectedSkillType) {
      const skillType = skillTypes.find(type => type.id === selectedSkillType);
      if (skillType && newEditionId && skillType.edition_id !== newEditionId) {
        setSelectedSkillType('');
      }
    }

    if (skillTypeToAdd) {
      const skillType = skillTypes.find(type => type.id === skillTypeToAdd);
      if (skillType && newEditionId && skillType.edition_id !== newEditionId) {
        setSkillTypeToAdd('');
      }
    }

    setSkillAccess(prev =>
      prev.filter(row => {
        const skillType = skillTypes.find(type => type.id === row.skill_type_id);
        return !newEditionId || !skillType || skillType.edition_id === newEditionId;
      })
    );
  };

  // Fills the form from GET /api/admin/fighter-types?id=. A stored null stays blank.
  const loadFighterType = (data: any) => {
    setFighterType(data.fighter_type || '');
    setBaseCost(data.cost?.toString() ?? '');
    setDelegationCost(data.delegation_cost?.toString() ?? '');
    if (data.edition_id) {
      setEditionId(data.edition_id);
    }
    const subtypes = Array.isArray(data.fighter_subtypes) ? data.fighter_subtypes : [];
    setSelectedFighterSubtypes(subtypes);
    setSavedFighterSubtypes(subtypes);
    setStats(Object.fromEntries(
      STATS.map(stat => [stat.key, data[stat.key]?.toString() ?? ''])
    ) as Record<StatKey, string>);
    // A stored null starting XP is N/A, so it must not load as 0
    setStartingXp(data.starting_xp?.toString() ?? '');
    setSpecialRules(data.special_rules || []);
    setNewSpecialRule('');
    setFlags(Object.fromEntries(FLAGS.map(flag => [flag.key, !!data[flag.key]])) as Record<FlagKey, boolean>);
    setAlignment(data.alignment || '');
    setSelectedEquipment(data.default_equipment || []);
    setSelectedSkills(data.default_skills || []);
    setEquipmentListSelections(data.equipment_list || []);
    setEquipmentDiscounts(data.equipment_discounts || []);
    setGangTypeCosts(Array.isArray(data.gang_type_costs) ? data.gang_type_costs : []);
    setAvailability(Array.isArray(data.availability) ? data.availability : null);
    setCountLimits(Array.isArray(data.count_limits) ? data.count_limits : null);
    setVariantName(data.fighter_variant || '');
    setSpecialisationCatalogId(data.fighter_specialisation_id || '');
    setEquipmentSelection(data.equipment_selection ? dataModelToGui(data.equipment_selection) : {});
    setSkillAccess(data.skill_access || []);
  };

  const handleVariantChange = async (fighterTypeId: string) => {
    clearPickedFighterType();
    setSelectedFighterTypeId(fighterTypeId);
    if (!fighterTypeId) return;

    const generation = fetchGenerationRef.current;
    setIsFetchingDetails(true);

    try {
      const response = await fetch(`/api/admin/fighter-types?id=${fighterTypeId}`);
      if (!response.ok) {
        throw new Error(`Failed to fetch fighter type details: ${response.status}`);
      }
      const data = await response.json();
      if (fetchGenerationRef.current !== generation) return;
      loadFighterType(data);
    } catch (error) {
      if (fetchGenerationRef.current !== generation) return;
      console.error('Error fetching fighter type details:', error);
      toast.error("Error", { description: error instanceof Error ? error.message : "Failed to fetch fighter type details" });
    } finally {
      if (fetchGenerationRef.current === generation) {
        setIsFetchingDetails(false);
      }
    }
  };

  const handleFighterTypeComboChange = (comboString: string) => {
    setSelectedFighterTypeCombo(comboString);
    clearPickedFighterType();
    setVariantOptions([]);

    // An empty subtype is valid for N26 (`Type||gangTypeId`). A missing segment is not.
    const [comboType, comboSubtypes, comboGangTypeId] = comboString.split('|');
    if (!comboType || comboSubtypes == null || !comboGangTypeId) return;

    // The whole subtype list has to match, not just contain the first one: with
    // multi-subtype fighter types a "Ganger" combo would otherwise also swallow every
    // "Ganger, Specialist" type and mix their variants together.
    const options: VariantOption[] = fighterTypes
      .filter(f =>
        f.fighter_type === comboType &&
        formatFighterSubtypes(f.fighter_subtypes) === comboSubtypes &&
        f.gang_type_id === comboGangTypeId
      )
      .map(f => ({ id: f.id, label: f.fighter_variant || f.fighter_specialisation || 'Default' }))
      .sort((a, b) =>
        a.label === 'Default' ? -1
        : b.label === 'Default' ? 1
        : a.label.localeCompare(b.label)
      );

    setVariantOptions(options);

    const defaultOption = options.find(option => option.label === 'Default');
    if (defaultOption) {
      void handleVariantChange(defaultOption.id);
    }
  };

  const handleAddSpecialRule = () => {
    const rule = newSpecialRule.trim();
    if (rule && !specialRules.includes(rule)) {
      setSpecialRules(prev => [...prev, rule]);
    }
    setNewSpecialRule('');
  };

  const handleAddAdjustedCost = () => {
    if (!selectedAdjustedCostEquipment || !adjustedCostAmount) {
      toast.error('Please select equipment and enter an adjusted cost');
      return false;
    }

    const cost = parseInt(adjustedCostAmount);
    if (isNaN(cost) || cost < 0) {
      toast.error('Please enter a valid cost (must be 0 or greater)');
      return false;
    }

    setEquipmentDiscounts(prev => [
      ...prev,
      { equipment_id: selectedAdjustedCostEquipment, adjusted_cost: cost },
    ]);
  };

  const closeGangCostDialog = () => {
    setShowGangCostDialog(false);
    setSelectedGangTypeForCost('');
    setSelectedGangAffiliationForCost('');
    setGangAdjustedCost('');
  };

  const handleAddGangCost = () => {
    const cost = parseInt(gangAdjustedCost);
    if (!selectedGangTypeForCost || isNaN(cost) || cost < 0) {
      toast.error('Please select a gang type and enter a cost of 0 or more');
      return false;
    }

    const newGangCost: FighterTypeGangCost = {
      gang_type_id: selectedGangTypeForCost,
      adjusted_cost: cost,
      gang_affiliation_id: selectedGangAffiliationForCost || null
    };

    // One cost per gang type and affiliation: a repeat replaces the earlier one
    setGangTypeCosts(prev => [
      ...prev.filter(item => !(
        item.gang_type_id === newGangCost.gang_type_id &&
        (item.gang_affiliation_id ?? null) === newGangCost.gang_affiliation_id
      )),
      newGangCost,
    ]);
    closeGangCostDialog();
    return true;
  };

  const closeAvailabilityDialog = () => {
    setShowAvailabilityDialog(false);
    setRuleTarget('type');
    setRuleFighterSubtype('');
    setRuleGangType('');
    setRuleGangOrigin('');
    setRuleGangSubtype('');
    setRuleExcluded(false);
  };

  const handleAddAvailabilityRule = () => {
    // A type rule names this fighter type; the save fills in the id of a new one
    const rule: FighterTypeGrant = {
      fighter_type_id: ruleTarget === 'subtype' ? null : (selectedFighterTypeId || null),
      fighter_subtype: ruleTarget === 'subtype' ? ruleFighterSubtype : null,
      gang_type_id: ruleGangType || null,
      gang_origin_id: ruleGangOrigin || null,
      gang_subtype_id: ruleGangSubtype || null,
      excluded: ruleTarget === 'subtype' ? true : ruleExcluded
    };

    if (availabilityRules.some(r => availabilityKey(r) === availabilityKey(rule))) {
      toast.error('That combination is already on the list');
      return false;
    }

    setAvailability(prev => [...(prev ?? []), rule]);
    closeAvailabilityDialog();
  };

  const isCrew = selectedFighterSubtypes.includes('Crew');
  const isStatRequired = (key: StatKey) =>
    key === 'ballistic_skill' || (key !== 'save' && !isCrew);

  const missingRequired =
    !gangTypeId ||
    !fighterType.trim() ||
    !baseCost ||
    (!allowMultipleSubtypes && selectedFighterSubtypes.length === 0) ||
    STATS.some(stat => isStatRequired(stat.key) && !stats[stat.key]);

  const handleSubmit = async () => {
    if (missingRequired || (isEdit && !selectedFighterTypeId)) {
      toast.error('Please fill in all required fields');
      return;
    }

    setIsSaving(true);
    try {
      const body = {
        fighter_type: fighterType.trim(),
        cost: parseInt(baseCost),
        gang_type_id: gangTypeId,
        fighter_subtypes: selectedFighterSubtypes,
        fighter_variant: variantName.trim() || null,
        fighter_specialisation_id: specialisationCatalogId || null,
        ...Object.fromEntries(STATS.map(stat => [stat.key, toNumber(stats[stat.key])])),
        save: showSave ? toNumber(stats.save) : null,
        // Blank means N/A — a type that can never gain XP — and is sent as an
        // explicit null. Editions without the concept send 0: the field is hidden
        // for them, and their fighters do gain XP, starting from none.
        starting_xp: showStartingXp ? toNumber(startingXp) : 0,
        special_rules: specialRules,
        ...flags,
        alignment: showAlignment ? (alignment || null) : null,
        delegation_cost: toNumber(delegationCost),
        default_equipment: selectedEquipment,
        default_skills: selectedSkills,
        equipment_list: equipmentListSelections,
        equipment_discounts: equipmentDiscounts,
        equipment_selection: guiToDataModel(equipmentSelection),
        gang_type_costs: gangTypeCosts,
        ...(availability ? { availability: availabilityRules } : {}),
        ...(countLimits ? { count_limits: countLimits } : {}),
        skill_access: skillAccess
      };

      const response = await fetch(
        isEdit ? `/api/admin/fighter-types?id=${selectedFighterTypeId}` : '/api/admin/fighter-types',
        {
          method: isEdit ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
      );

      if (!response.ok) {
        const errorData = await response.json().catch(() => null);
        throw new Error(errorData?.error || `Server error: ${response.status} ${response.statusText}`);
      }

      toast.success(isEdit ? 'Fighter type updated successfully' : 'Fighter type created successfully');

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin-fighter-types'] }),
        queryClient.invalidateQueries({ queryKey: ['admin-gang-types'] }),
        queryClient.invalidateQueries({ queryKey: ['admin-fighter-subtypes'] }),
        queryClient.invalidateQueries({ queryKey: ['admin-skill-types'] }),
        queryClient.invalidateQueries({ queryKey: ['admin-lineages'] }),
      ]);

      if (isEdit) {
        setSavedFighterSubtypes(selectedFighterSubtypes);
      } else {
        onClose();
      }
    } catch (error) {
      console.error('Error saving fighter type:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to save fighter type');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 bg-black/50 dark:bg-neutral-700/50 flex justify-center items-center z-50 px-[10px]"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="bg-card rounded-lg shadow-xl w-full max-w-4xl min-h-0 max-h-svh overflow-y-auto flex flex-col">
        <div className="border-b px-[10px] py-2 flex justify-between items-center">
          <div>
            <h3 className="text-xl md:text-2xl font-bold text-foreground">
              {isEdit ? 'Edit Fighter Type' : 'Add Fighter Type'}
            </h3>
            <p className="text-sm text-muted-foreground">Fields marked with * are required.</p>
          </div>
          <button
            onClick={onClose}
            className="text-muted-foreground hover:text-muted-foreground text-xl"
          >
            ×
          </button>
        </div>

        <div className="px-[10px] py-4 overflow-y-auto grow">
          <div className="space-y-4">
            <EditionSelect value={editionId} onChange={handleEditionChange} defaultToCurrent />

            <div>
              <label className="block text-sm font-medium text-muted-foreground mb-1">
                {isEdit ? 'Filter by Gang Type' : 'Gang Type *'}
              </label>
              <select
                value={gangTypeId}
                onChange={(e) => handleGangTypeChange(e.target.value)}
                className="w-full p-2 border rounded-md"
                disabled={isSaving}
              >
                <option value="">{isEdit ? 'All Gang Types' : 'Select gang type'}</option>
                {filteredGangTypes.map((type) => (
                  <option key={type.id} value={type.id}>
                    {type.gang_type}
                  </option>
                ))}
              </select>
            </div>

            {isEdit && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Select Fighter Type
                  </label>
                  <select
                    value={selectedFighterTypeCombo}
                    onChange={(e) => handleFighterTypeComboChange(e.target.value)}
                    className="w-full p-2 border rounded-md"
                    disabled={!gangTypeId || isSaving}
                  >
                    <option value="">
                      {!gangTypeId ? "Select a gang type first" : "Select a fighter type"}
                    </option>
                    {fighterTypeCombos.map((combo) => (
                      <option key={`${combo.type}-${combo.subtype}-${combo.gang_type_id}`} value={`${combo.type}|${combo.subtype}|${combo.gang_type_id}`}>
                        {`${combo.type} (${formatFighterSubtypeDisplay(combo.subtype ? combo.subtype.split(', ') : [], editionSlug)})`}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Select Fighter Variant (Default selected automatically)
                  </label>
                  <select
                    value={selectedFighterTypeId}
                    onChange={(e) => handleVariantChange(e.target.value)}
                    className="w-full p-2 border rounded-md"
                    disabled={!selectedFighterTypeCombo || variantOptions.length === 0 || isSaving}
                  >
                    <option value="">
                      {!selectedFighterTypeCombo
                        ? "Select a fighter type first"
                        : variantOptions.length === 0
                          ? "Loading variants..."
                          : "Select a variant"
                      }
                    </option>
                    {variantOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {showForm && (
              <>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Fighter Type *
                  </label>
                  <Input
                    type="text"
                    value={fighterType}
                    onChange={(e) => setFighterType(e.target.value)}
                    placeholder="e.g. Stimmer"
                    className="w-full"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Fighter Variant
                  </label>
                  <Input
                    type="text"
                    value={variantName}
                    onChange={(e) => setVariantName(e.target.value)}
                    onBlur={() => {
                      if (!isEdit) return;
                      // Rename the picked row in the variant picker too
                      setVariantOptions(prev =>
                        prev.map(option =>
                          option.id === selectedFighterTypeId
                            ? { ...option, label: variantName.trim() || 'Default' }
                            : option
                        )
                      );
                    }}
                    placeholder="e.g. Bonecrusher"
                    className="w-full"
                  />
                  <p className="text-xs text-muted-foreground mt-1">
                    Leave blank for the family&apos;s default row.
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Fighter Specialisation
                  </label>
                  <select
                    value={specialisationCatalogId}
                    onChange={(e) => setSpecialisationCatalogId(e.target.value)}
                    className="w-full p-2 border rounded-md"
                  >
                    <option value="">None</option>
                    {fighterSpecialisations.map((specialisation) => (
                      <option key={specialisation.id} value={specialisation.id}>
                        {specialisation.specialisation_name}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">
                    The Specialist pick (Heavy, Gunner, …). Separate from the variant.
                  </p>
                </div>
              </div>

              {/* Fighter Subtype — full width when multi-select (n26) */}
              {allowMultipleSubtypes && (
                <div className="mb-4">
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Fighter Subtype
                  </label>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-x-4 gap-y-2">
                    {fighterSubtypesForDisplay.map((fighterSubtype) => (
                      <label key={fighterSubtype.id} className="flex items-center gap-2 text-sm cursor-pointer">
                        <Checkbox
                          checked={selectedFighterSubtypes.includes(fighterSubtype.subtype_name)}
                          onCheckedChange={(checked) => handleToggleFighterSubtype(fighterSubtype.subtype_name, checked === true)}
                        />
                        <span>{fighterSubtype.subtype_name}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {/* Base Cost, Alignment, Delegation Cost, Starting XP (+ single-select
                  subtype). Always 2 columns: single-select editions show 4 items
                  (subtype, base cost, alignment, delegation cost), multi-select
                  editions show 4 items too (subtype moved above, but Starting XP
                  fills the slot) -- either way the grid fills evenly. */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
                {!allowMultipleSubtypes && (
                  <div>
                    <label className="block text-sm font-medium text-muted-foreground mb-1">
                      Fighter Subtype *
                    </label>
                    <select
                      value={selectedFighterSubtypes[0] ?? ''}
                      onChange={(e) => setSelectedFighterSubtypes(e.target.value ? [e.target.value] : [])}
                      className="w-full p-2 border rounded-md"
                    >
                      <option value="">Select fighter subtype</option>
                      {fighterSubtypesForDisplay.map((fighterSubtype) => (
                        <option key={fighterSubtype.id} value={fighterSubtype.subtype_name}>
                          {fighterSubtype.subtype_name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Base Cost *
                  </label>
                  <Input
                    type="number"
                    value={baseCost}
                    onChange={(e) => setBaseCost(e.target.value)}
                    placeholder="e.g. 125"
                    className="w-full"
                    min="0"
                  />
                </div>

                {showAlignment && (
                  <div>
                    <label className="block text-sm font-medium text-muted-foreground mb-1">
                      Alignment
                    </label>
                    <select
                      value={alignment}
                      onChange={(e) => setAlignment(e.target.value)}
                      className="w-full p-2 border rounded-md"
                    >
                      <option value="">Select Alignment</option>
                      <option value="Law Abiding">Law Abiding</option>
                      <option value="Outlaw">Outlaw</option>
                      <option value="Unaligned">Unaligned</option>
                    </select>
                  </div>
                )}

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Delegation Cost
                  </label>
                  <Input
                    type="number"
                    value={delegationCost}
                    onChange={(e) => setDelegationCost(e.target.value)}
                    placeholder="e.g. 50"
                    className="w-full"
                    min="0"
                  />
                </div>

                {showStartingXp && (
                  <div>
                    <label className="block text-sm font-medium text-muted-foreground mb-1">
                      Starting XP
                    </label>
                    <Input
                      type="number"
                      value={startingXp}
                      onChange={(e) => setStartingXp(e.target.value)}
                      placeholder="Leave blank for N/A"
                      className="w-full"
                      min="0"
                    />
                    <p className="mt-1 text-xs text-muted-foreground">
                      Blank means this type can never gain XP.
                    </p>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-4 sm:grid-cols-6 md:grid-cols-12 gap-2 md:gap-4">
                {STATS.filter(stat => stat.key !== 'save' || showSave).map(stat => (
                  <div key={stat.key}>
                    <label className="block text-xs font-medium text-muted-foreground mb-1">
                      {stat.label} {isStatRequired(stat.key) && '*'}
                    </label>
                    <Input
                      type="text"
                      value={stats[stat.key]}
                      onChange={(e) => setStats(prev => ({ ...prev, [stat.key]: e.target.value }))}
                      className="w-14 text-center"
                    />
                  </div>
                ))}
              </div>

              <div>
                <label className="block text-sm font-medium text-muted-foreground mb-1">
                  Special Rules
                </label>
                <div className="flex space-x-2 mb-2">
                  <Input
                    type="text"
                    value={newSpecialRule}
                    onChange={(e) => setNewSpecialRule(e.target.value)}
                    placeholder="Add a Special Rule"
                    className="grow"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddSpecialRule();
                      }
                    }}
                  />
                  <Button
                    onClick={handleAddSpecialRule}
                    type="button"
                  >
                    Add
                  </Button>
                </div>
                <div className="flex flex-wrap gap-2 mt-2">
                  {specialRules.map((rule) => (
                    <div
                      key={rule}
                      className="bg-muted px-3 py-1 rounded-full flex items-center text-sm"
                    >
                      <span>{rule}</span>
                      <button
                        type="button"
                        onClick={() => setSpecialRules(prev => prev.filter(r => r !== rule))}
                        className="ml-2 text-muted-foreground hover:text-foreground focus:outline-hidden"
                      >
                        <HiX className="h-4 w-4" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-3">
                {FLAGS.filter(flag => flag.key !== 'is_vehicle' || hasVehicles(editionSlug)).map(flag => (
                  <div key={flag.key} className="flex items-center space-x-2">
                    <Checkbox
                      id={flag.key}
                      checked={flags[flag.key]}
                      onCheckedChange={(checked) => setFlags(prev => ({ ...prev, [flag.key]: checked === true }))}
                    />
                    <label
                      htmlFor={flag.key}
                      className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
                    >
                      {flag.label}
                    </label>
                  </div>
                ))}
              </div>

              <div>
                <label className="block text-sm font-medium text-muted-foreground mb-1">
                  Default Skills
                </label>
                <div className="space-y-2">
                  <select
                    value={selectedSkillType}
                    onChange={(e) => {
                      const value = e.target.value;
                      startTransition(() => {
                        setSelectedSkillType(value);
                      });
                    }}
                    className="w-full p-2 border rounded-md"
                  >
                    <option value="">Select a skill set</option>

                    {groupedSkillTypes.map(([groupLabel, skillList]) => (
                      <optgroup key={groupLabel} label={groupLabel}>
                        {skillList.map((type) => (
                          <option key={type.id} value={type.id}>
                            {type.skill_type}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>

                  <select
                    value=""
                    onChange={(e) => {
                      const value = e.target.value;
                      if (value && !selectedSkills.includes(value)) {
                        setSelectedSkills([...selectedSkills, value]);
                      }
                    }}
                    className="w-full p-2 border rounded-md"
                    disabled={!selectedSkillType}
                  >
                    <option value="">Select a skill to add</option>
                    {availableSkills.map((skill) => (
                      <option key={skill.id} value={skill.id}>
                        {skill.skill_name}
                      </option>
                    ))}
                  </select>

                  <div className="mt-2 flex flex-wrap gap-2">
                    {selectedSkills.map((skillId) => {
                      const skill = findSkill(skillId);
                      if (!skill) return null;

                      return (
                        <div
                          key={skill.id}
                          className="flex items-center gap-1 px-2 py-1 rounded-full text-sm bg-muted"
                        >
                          <span>{skill.skill_name}</span>
                          <button
                            type="button"
                            onClick={() => setSelectedSkills(selectedSkills.filter(id => id !== skill.id))}
                            className="hover:text-red-500 focus:outline-hidden"
                          >
                            <HiX className="h-4 w-4" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-muted-foreground mb-1">
                  Skill Access
                </label>
                <div className="overflow-hidden rounded-md border mb-2">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="bg-muted border-b">
                        <th className="px-4 py-2 text-left font-medium">Skill Set</th>
                        <th className="px-4 py-2 text-left font-medium">Access Level</th>
                        <th className="px-4 py-2 text-center font-medium">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {skillAccess.map((row, idx) => {
                        const skillType = skillTypes.find(st => st.id === row.skill_type_id);
                        return (
                          <tr key={row.skill_type_id} className="border-b last:border-0">
                            <td className="px-4 py-2">{skillType?.skill_type || 'Unknown'}</td>
                            <td className="px-4 py-2">
                              <select
                                value={row.access_level}
                                onChange={e => {
                                  const newLevel = e.target.value as SkillAccess['access_level'];
                                  setSkillAccess(prev =>
                                    prev.map((r, i) =>
                                      i === idx ? { ...r, access_level: newLevel } : r
                                    )
                                  );
                                }}
                                className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-muted text-foreground"
                              >
                                <option value="primary">Primary</option>
                                <option value="secondary">Secondary</option>
                                <option value="allowed">Allowed</option>
                              </select>
                            </td>
                            <td className="px-4 py-2 text-center">
                              <button
                                type="button"
                                onClick={() =>
                                  setSkillAccess(prev =>
                                    prev.filter((_, i) => i !== idx)
                                  )
                                }
                                className="text-gray-400 hover:text-red-600 transition-colors"
                                title="Remove"
                              >
                                <LuTrash2 className="h-4 w-4" />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div className="flex items-center gap-2">
                  <select
                    value={skillTypeToAdd}
                    onChange={e => setSkillTypeToAdd(e.target.value)}
                    className="p-1 border rounded-sm"
                  >
                    <option value="">Add Skill Set</option>
                    {filteredSkillTypes
                      .filter(st => !skillAccess.some(sa => sa.skill_type_id === st.id))
                      .map(st => (
                        <option key={st.id} value={st.id}>
                          {st.skill_type}
                        </option>
                      ))}
                  </select>
                  <Button
                    type="button"
                    onClick={() => {
                      if (
                        skillTypeToAdd &&
                        !skillAccess.some(sa => sa.skill_type_id === skillTypeToAdd)
                      ) {
                        setSkillAccess(prev => [
                          ...prev,
                          { skill_type_id: skillTypeToAdd, access_level: 'allowed' }
                        ]);
                        setSkillTypeToAdd('');
                      }
                    }}
                    disabled={!skillTypeToAdd}
                    size="sm"
                  >
                    Add
                  </Button>
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-muted-foreground mb-1">
                  Default Equipment
                </label>
                {/* Repeats are allowed: a fighter can start with two of the same item */}
                <select
                  value=""
                  onChange={(e) => {
                    const value = e.target.value;
                    if (value) {
                      setSelectedEquipment([...selectedEquipment, value]);
                    }
                  }}
                  className="w-full p-2 border rounded-md"
                >
                  <option value="">Select equipment to add</option>
                  {filteredEquipment
                    .map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.equipment_name}
                      </option>
                    ))}
                </select>

                <div className="mt-2 flex flex-wrap gap-2">
                  {selectedEquipment.map((equipId, index) => {
                    const item = equipment.find(e => e.id === equipId);
                    if (!item) return null;

                    return (
                      <div
                        key={`${item.id}-${index}`}
                        className="flex items-center gap-1 px-2 py-1 rounded-full text-sm bg-muted"
                      >
                        <span>{item.equipment_name}</span>
                        <button
                          type="button"
                          onClick={() => setSelectedEquipment(selectedEquipment.filter((_, i) => i !== index))}
                          className="hover:text-red-500 focus:outline-hidden"
                        >
                          <HiX className="h-4 w-4" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="mt-2">
                <label className="block text-sm font-medium text-muted-foreground mb-1">
                  Fighter&apos;s Equipment List
                </label>
                <select
                  value=""
                  onChange={(e) => {
                    const value = e.target.value;
                    if (value && !equipmentListSelections.includes(value)) {
                      setEquipmentListSelections([...equipmentListSelections, value]);
                    }
                  }}
                  className="w-full p-2 border rounded-md"
                >
                  <option value="">Available equipment</option>
                  {[...filteredEquipment]
                    .sort((a, b) => a.equipment_name.localeCompare(b.equipment_name))
                    .map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.equipment_name} ({item.equipment_category})
                      </option>
                    ))}
                </select>

                <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
                  {Object.entries(
                    equipmentListSelections
                      .map(equipId => equipment.find(e => e.id === equipId))
                      .filter((item): item is EquipmentWithId => !!item?.equipment_category)
                      .sort((a, b) =>
                        compareEquipmentCategories(a.equipment_category!, b.equipment_category!, editionSlug)
                        || a.equipment_name.localeCompare(b.equipment_name)
                      )
                      .reduce((groups, item) => {
                        const category = item.equipment_category!;
                        if (!groups[category]) groups[category] = [];
                        groups[category].push(item);
                        return groups;
                      }, {} as Record<string, EquipmentWithId[]>)
                  ).map(([category, items]) => (
                    <div key={category} className="flex flex-col gap-1 p-1">
                      <div className="text-sm font-bold text-muted-foreground">{category}</div>

                      {items.map(item => {
                        const adjustedCost = equipmentDiscounts.find(discount => discount.equipment_id === item.id);

                        return (
                          <div
                            key={item.id}
                            className="flex justify-between items-center gap-2 rounded-full text-sm bg-muted px-2 py-1"
                          >
                            <span>{item.equipment_name}</span>
                            <div className="flex items-center gap-2">
                              <span className={`text-right ${adjustedCost ? 'font-bold' : ''}`}>
                                {adjustedCost ? adjustedCost.adjusted_cost : item.cost}
                              </span>
                              <button
                                type="button"
                                onClick={() => setEquipmentListSelections(equipmentListSelections.filter(id => id !== item.id))}
                                className="hover:text-red-500 focus:outline-hidden"
                              >
                                <HiX className="h-4 w-4" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>

              <div className="col-span-3">
                <label className="block text-sm font-medium text-muted-foreground mb-1">
                  Equipment Adjusted Costs
                </label>
                <Button
                  onClick={() => setShowAdjustedCostDialog(true)}
                  variant="outline"
                  size="sm"
                  className="mb-2"
                  disabled={!gangTypeId}
                >
                  Add Equipment Adjusted Cost
                </Button>
                {!gangTypeId && (
                  <p className="text-sm text-muted-foreground mb-2">
                    Select a gang type to add equipment adjusted costs
                  </p>
                )}

                {equipmentDiscounts.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {equipmentDiscounts.map((adjusted_cost) => {
                      const item = equipment.find(e => e.id === adjusted_cost.equipment_id);
                      if (!item) return null;

                      return (
                        <div
                          key={adjusted_cost.equipment_id}
                          className="flex items-center gap-1 px-2 py-1 rounded-full text-sm bg-muted"
                        >
                          <span>{item.equipment_name} ({adjusted_cost.adjusted_cost} credits)</span>
                          <button
                            onClick={() => setEquipmentDiscounts(prev =>
                              prev.filter(d => d.equipment_id !== adjusted_cost.equipment_id)
                            )}
                            className="hover:text-red-500 focus:outline-hidden"
                          >
                            <HiX className="h-4 w-4" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {showAdjustedCostDialog && (
                  <Modal
                    title="Equipment Adjusted Cost Menu"
                    helper="Select equipment and enter an adjusted cost"
                    width="sm"
                    onClose={() => {
                      setShowAdjustedCostDialog(false);
                      setSelectedAdjustedCostEquipment("");
                      setAdjustedCostAmount("");
                    }}
                    onConfirm={handleAddAdjustedCost}
                    confirmText="Save Adjusted Cost"
                    confirmDisabled={!selectedAdjustedCostEquipment || !adjustedCostAmount || parseInt(adjustedCostAmount) < 0}
                  >
                    <div className="space-y-4">
                      <div>
                        <label className="block text-sm font-medium mb-1">Equipment</label>
                        <select
                          value={selectedAdjustedCostEquipment}
                          onChange={(e) => setSelectedAdjustedCostEquipment(e.target.value)}
                          className="w-full p-2 border rounded-md"
                        >
                          <option value="">Select equipment</option>
                          {filteredEquipment
                            .filter(item => !equipmentDiscounts.some(
                              adjusted_cost => adjusted_cost.equipment_id === item.id
                            ))
                            .map((item) => (
                              <option key={item.id} value={item.id}>
                                {item.equipment_name}
                              </option>
                            ))}
                        </select>
                      </div>

                      <div>
                        <label className="block text-sm font-medium mb-1">Adjusted Cost (credits)</label>
                        <Input
                          type="number"
                          value={adjustedCostAmount}
                          onChange={(e) => setAdjustedCostAmount(e.target.value)}
                          placeholder="Enter adjusted cost in credits"
                          min="0"
                          onKeyDown={(e) => {
                            if (e.key === '-') {
                              e.preventDefault();
                            }
                          }}
                        />
                      </div>
                    </div>
                  </Modal>
                )}
              </div>

              <div className="col-span-3">
                <label className="block text-sm font-medium text-muted-foreground mb-1">
                  Gang-Specific Costs
                </label>
                <Button
                  onClick={() => setShowGangCostDialog(true)}
                  variant="outline"
                  size="sm"
                  className="mb-2"
                >
                  Add Gang-Specific Cost
                </Button>

                {gangTypeCosts.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {gangTypeCosts.map((gangCost, index) => {
                      const gangType = gangTypes.find(g => g.id === gangCost.gang_type_id);
                      const affiliation = gangCost.gang_affiliation_id
                        ? gangAffiliations.find(a => a.id === gangCost.gang_affiliation_id)
                        : null;
                      const gangLabel = gangType?.gang_type || 'Unknown Gang';

                      return (
                        <div
                          key={`${gangCost.gang_type_id}-${gangCost.gang_affiliation_id || 'none'}`}
                          className="flex items-center gap-1 px-2 py-1 rounded-full text-sm bg-muted"
                        >
                          <span>
                            {affiliation ? `${gangLabel} (${affiliation.name})` : gangLabel} - {gangCost.adjusted_cost} credits
                          </span>
                          <button
                            onClick={() => setGangTypeCosts(gangTypeCosts.filter((_, i) => i !== index))}
                            className="hover:text-red-500 focus:outline-hidden"
                          >
                            <HiX className="h-4 w-4" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {showGangCostDialog && (
                  <Modal
                    title="Gang-Specific Cost"
                    helper="Select a gang type, optionally select an affiliation, and enter an adjusted cost for this fighter"
                    onClose={closeGangCostDialog}
                    onConfirm={handleAddGangCost}
                    confirmText="Save Cost"
                    confirmDisabled={!selectedGangTypeForCost || !gangAdjustedCost}
                  >
                    <div className="space-y-4">
                      <div>
                        <label className="block text-sm font-medium mb-1">Gang Type *</label>
                        <select
                          value={selectedGangTypeForCost}
                          onChange={(e) => setSelectedGangTypeForCost(e.target.value)}
                          className="w-full p-2 border rounded-md"
                        >
                          <option value="">Select a gang type</option>
                          {filteredGangTypes.map((gangType) => (
                            <option key={gangType.id} value={gangType.id}>
                              {gangType.gang_type}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="block text-sm font-medium mb-1">Gang Affiliation (Optional)</label>
                        <select
                          value={selectedGangAffiliationForCost}
                          onChange={(e) => setSelectedGangAffiliationForCost(e.target.value)}
                          className="w-full p-2 border rounded-md"
                        >
                          <option value="">None (applies to all gangs of this type)</option>
                          {filteredGangAffiliations.map((affiliation) => (
                            <option key={affiliation.id} value={affiliation.id}>
                              {affiliation.name}
                            </option>
                          ))}
                        </select>
                        <p className="text-xs text-muted-foreground mt-1">
                          If no affiliation is selected, this cost applies to all gangs of the selected type. If an affiliation is selected, this cost only applies to gangs with that specific affiliation.
                        </p>
                      </div>

                      <div>
                        <label className="block text-sm font-medium mb-1">Adjusted Cost (credits) *</label>
                        <Input
                          type="number"
                          value={gangAdjustedCost}
                          onChange={(e) => setGangAdjustedCost(e.target.value)}
                          placeholder="Enter adjusted cost in credits"
                          min="0"
                          onKeyDown={(e) => {
                            if (e.key === '-') {
                              e.preventDefault();
                            }
                          }}
                        />
                      </div>
                    </div>
                  </Modal>
                )}
              </div>

              {/* Gang Availability — fighter_type_availability grants and denies */}
              <div className="col-span-3">
                <label className="block text-sm font-medium text-muted-foreground mb-1">
                  Gang Availability
                </label>
                <Button
                  onClick={() => setShowAvailabilityDialog(true)}
                  variant="outline"
                  size="sm"
                  className="mb-2"
                  disabled={availability === null}
                >
                  Add Rule
                </Button>

                {availabilityRules.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {availabilityRules.map((rule) => {
                      const scope = formatGangScope(rule, gangScopeLists);
                      const target = rule.fighter_subtype
                        ? `Deny '${rule.fighter_subtype}'`
                        : rule.excluded ? 'Deny' : 'Grant';

                      return (
                        <div
                          key={availabilityKey(rule)}
                          className="flex items-center gap-1 px-2 py-1 rounded-full text-sm bg-muted"
                        >
                          <span>{target} — {scope}</span>
                          <button
                            type="button"
                            onClick={() => setAvailability(prev =>
                              (prev ?? []).filter(r => availabilityKey(r) !== availabilityKey(rule))
                            )}
                            className="hover:text-red-500 focus:outline-hidden"
                          >
                            <HiX className="h-4 w-4" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {showAvailabilityDialog && (
                  <Modal
                    title="Gang Availability Rule"
                    helper="Grants add this fighter type to gangs matching the scope. Denies remove it, but only from the gang's own gang type, and never a fighter another rule granted."
                    onClose={closeAvailabilityDialog}
                    onConfirm={handleAddAvailabilityRule}
                    confirmText="Save Rule"
                    confirmDisabled={
                      // scope_chk: an all-null scope would apply to every gang in the game
                      (!ruleGangType && !ruleGangOrigin && !ruleGangSubtype)
                      || (ruleTarget === 'subtype' && !ruleFighterSubtype)
                    }
                    width="sm"
                  >
                    <div className="space-y-4">
                      <div>
                        <label className="block text-sm font-medium mb-1">Applies to</label>
                        <select
                          value={ruleTarget}
                          onChange={(e) => {
                            const next = e.target.value as 'type' | 'subtype';
                            setRuleTarget(next);
                            // target_chk: a subtype rule names no fighter to add, so it is a deny
                            if (next === 'subtype') {
                              setRuleExcluded(true);
                            } else {
                              setRuleFighterSubtype('');
                              setRuleExcluded(false);
                            }
                          }}
                          className="w-full p-2 border rounded-md"
                        >
                          <option value="type">This fighter type</option>
                          <option value="subtype" disabled={ruleSubtypeOptions.length === 0}>
                            Any fighter with subtype…
                          </option>
                        </select>
                        {ruleSubtypeOptions.length === 0 && (
                          <p className="text-sm text-muted-foreground mt-1">
                            Subtype rules need a subtype saved on this fighter type first.
                          </p>
                        )}
                      </div>

                      {ruleTarget === 'subtype' && (
                        <div>
                          <label className="block text-sm font-medium mb-1">Fighter Subtype</label>
                          <select
                            value={ruleFighterSubtype}
                            onChange={(e) => setRuleFighterSubtype(e.target.value)}
                            className="w-full p-2 border rounded-md"
                          >
                            <option value="">Select a Fighter Subtype</option>
                            {ruleSubtypeOptions.map((subtype) => (
                              <option key={subtype} value={subtype}>{subtype}</option>
                            ))}
                          </select>
                          <p className="text-sm text-muted-foreground mt-1">
                            A blanket rule, shared with every other fighter type carrying this subtype.
                            Only the subtypes this fighter type has are listed, because those are the
                            rules this screen owns.
                          </p>
                        </div>
                      )}

                      <GangScopeSelects
                        {...gangScopeSelectLists}
                        gangTypeId={ruleGangType}
                        onGangTypeChange={setRuleGangType}
                        gangOriginId={ruleGangOrigin}
                        onGangOriginChange={setRuleGangOrigin}
                        gangSubtypeId={ruleGangSubtype}
                        onGangSubtypeChange={setRuleGangSubtype}
                      />

                      <label className="flex items-start space-x-2">
                        <Checkbox
                          checked={ruleExcluded}
                          onCheckedChange={(checked) => setRuleExcluded(checked === true)}
                          disabled={ruleTarget === 'subtype'}
                          className="mt-1"
                        />
                        <div>
                          <span className="text-sm font-medium text-muted-foreground">Deny</span>
                          <p className="text-sm text-muted-foreground mt-1">
                            {ruleTarget === 'subtype'
                              ? 'A subtype rule can only ever be a deny — it names no fighter to add.'
                              : 'Removes this fighter type from matching gangs instead of granting it.'}
                          </p>
                        </div>
                      </label>
                    </div>
                  </Modal>
                )}
              </div>

              <CountLimitsEditor
                limits={countLimits}
                onChange={setCountLimits}
                disabled={false}
                helper="How many of this fighter type a gang may have. Leave the gang fields on Any for every gang; the most specific matching limit wins."
                labelLists={gangScopeLists}
                selectLists={gangScopeSelectLists}
              />

              <div className="col-span-3">
                <label className="block text-sm font-medium text-muted-foreground mb-1">
                  Equipment Selection
                </label>
                <AdminFighterEquipmentSelection
                  key={`equipment-selection-${selectedFighterTypeId}`}
                  equipment={filteredEquipment}
                  equipmentSelection={equipmentSelection}
                  setEquipmentSelection={setEquipmentSelection}
                  disabled={false}
                />
              </div>
            </>
          )}
          </div>
        </div>

        <div className="border-t px-[10px] py-2 flex justify-end gap-2">
          <Button
            variant="outline"
            onClick={onClose}
            disabled={isSaving}
          >
            Cancel
          </Button>
          <Button
            onClick={handleSubmit}
            disabled={!showForm || missingRequired || isSaving}
            className="px-4 py-2 bg-neutral-900 text-white rounded-sm hover:bg-gray-800"
          >
            {isEdit
              ? (isSaving ? 'Updating...' : 'Update Fighter Type')
              : (isSaving ? 'Creating...' : 'Create Fighter Type')}
          </Button>
        </div>
      </div>
    </div>
  );
}
