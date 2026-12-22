'use client';

import { useState, useRef, useMemo } from 'react';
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
import { compareEquipmentCategories } from "@/utils/getEquipmentCategoryRank";
import { AdminFighterEquipmentSelection, EquipmentSelection, guiToDataModel, dataModelToGui } from "@/components/admin/admin-fighter-equipment-selection";
import { CountLimitsEditor, GangScope } from "@/components/admin/gang-scope-options";
import { NameListInput } from "@/components/admin/name-list-input";
import { RemovableChip } from "@/components/admin/removable-chip";
import { SkillSetSelect } from "@/components/admin/skill-set-select";
import { FighterTypeAdjustedCostsEditor, FighterTypeEquipmentDiscount } from "@/components/admin/fighter-type-adjusted-costs-editor";
import { FighterTypeAvailabilityEditor } from "@/components/admin/fighter-type-availability-editor";
import { FighterTypeGangCost, FighterTypeGangCostsEditor } from "@/components/admin/fighter-type-gang-costs-editor";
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

// A blank edition shows every edition's rows
const inEdition = <T extends { edition_id?: string | null }>(list: T[], editionId: string) =>
  editionId ? list.filter(item => item.edition_id === editionId) : list;

/**
 * Add and Edit Fighter Type. Edit first picks an existing fighter type and
 * loads it into the form; Add starts from a blank form. Both save every field.
 */
export function AdminFighterTypeModal({ mode, onClose }: AdminFighterTypeModalProps) {
  const isEdit = mode === 'edit';
  const queryClient = useQueryClient();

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

  const [selectedSkillType, setSelectedSkillType] = useState('');
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [skillAccess, setSkillAccess] = useState<SkillAccess[]>([]);
  const [skillTypeToAdd, setSkillTypeToAdd] = useState('');

  const [selectedEquipment, setSelectedEquipment] = useState<string[]>([]);
  const [equipmentListSelections, setEquipmentListSelections] = useState<string[]>([]);
  const [equipmentDiscounts, setEquipmentDiscounts] = useState<FighterTypeEquipmentDiscount[]>([]);
  const [equipmentSelection, setEquipmentSelection] = useState<EquipmentSelection>({});

  const [gangTypeCosts, setGangTypeCosts] = useState<FighterTypeGangCost[]>([]);

  // Edit: null until the fighter type's rules have loaded, so a failed load submits no key and
  // the save leaves the existing rows alone rather than deleting them. Add: nothing to load.
  const [availability, setAvailability] = useState<FighterTypeGrant[] | null>(isEdit ? null : []);
  // The subtypes as stored, which is what the save scopes blanket rules to. Kept apart from
  // selectedFighterSubtypes so a subtype ticked but not yet saved cannot be given a rule.
  const [savedFighterSubtypes, setSavedFighterSubtypes] = useState<string[]>([]);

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

  const filteredGangTypes = useMemo(() => inEdition(gangTypes, editionId), [gangTypes, editionId]);

  // Origin and subtype names repeat across editions under different ids
  const filteredGangOrigins = useMemo(() => inEdition(gangOriginList, editionId), [gangOriginList, editionId]);

  const filteredGangSubtypes = useMemo(() => inEdition(gangSubtypeList, editionId), [gangSubtypeList, editionId]);

  // Every edition's names label a saved rule; a rule dialog offers only this edition's.
  const gangScopeLists = { gangTypes, origins: gangOriginList, subtypes: gangSubtypeList };
  const gangScopeSelectLists = {
    gangTypes: filteredGangTypes,
    origins: filteredGangOrigins,
    subtypes: filteredGangSubtypes,
    editionSlug,
  };

  const filteredGangAffiliations = useMemo(() => inEdition(gangAffiliations, editionId), [gangAffiliations, editionId]);

  const filteredFighterSubtypes = useMemo(() => inEdition(fighterSubtypes, editionId), [fighterSubtypes, editionId]);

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

  const filteredSkillTypes = useMemo(() => inEdition(skillTypes, editionId), [skillTypes, editionId]);

  const filteredEquipment = useMemo(() => inEdition(equipment, editionId), [equipment, editionId]);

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

    const subtypeNames = new Set(inEdition(fighterSubtypes, newEditionId).map(fc => fc.subtype_name));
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
      const equipmentIds = new Set(inEdition(equipment, newEditionId).map(item => item.id));
      setSelectedEquipment(prev => prev.filter(id => equipmentIds.has(id)));
      setEquipmentListSelections(prev => prev.filter(id => equipmentIds.has(id)));
      setEquipmentDiscounts(prev => prev.filter(d => equipmentIds.has(d.equipment_id)));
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
          {/* Every control inside is disabled while a save runs */}
          <fieldset disabled={isSaving} className="min-w-0 space-y-4">
            <EditionSelect value={editionId} onChange={handleEditionChange} defaultToCurrent />

            <div>
              <label className="block text-sm font-medium text-muted-foreground mb-1">
                {isEdit ? 'Filter by Gang Type' : 'Gang Type *'}
              </label>
              <select
                value={gangTypeId}
                onChange={(e) => handleGangTypeChange(e.target.value)}
                className="w-full p-2 border rounded-md"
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
                    disabled={!gangTypeId}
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
                    disabled={!selectedFighterTypeCombo || variantOptions.length === 0}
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

              <NameListInput
                key={`special-rules-${selectedFighterTypeId}`}
                label="Special Rules"
                placeholder="Add a Special Rule"
                names={specialRules}
                onChange={setSpecialRules}
              />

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
                  <SkillSetSelect
                    skillTypes={filteredSkillTypes}
                    editionSlug={editionSlug}
                    value={selectedSkillType}
                    onChange={setSelectedSkillType}
                  />
                  <select
                    value=""
                    onChange={(e) => {
                      if (e.target.value) setSelectedSkills([...selectedSkills, e.target.value]);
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
                        <RemovableChip
                          key={skill.id}
                          label={skill.skill_name}
                          onRemove={() => setSelectedSkills(selectedSkills.filter(id => id !== skill.id))}
                        />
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
                  <SkillSetSelect
                    skillTypes={filteredSkillTypes.filter(st => !skillAccess.some(sa => sa.skill_type_id === st.id))}
                    editionSlug={editionSlug}
                    value={skillTypeToAdd}
                    onChange={setSkillTypeToAdd}
                    placeholder="Add Skill Set"
                    className="p-1 border rounded-sm"
                  />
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
                    if (e.target.value) setSelectedEquipment([...selectedEquipment, e.target.value]);
                  }}
                  className="w-full p-2 border rounded-md"
                >
                  <option value="">Select equipment to add</option>
                  {filteredEquipment.map((item) => (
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
                      <RemovableChip
                        key={`${item.id}-${index}`}
                        label={item.equipment_name}
                        onRemove={() => setSelectedEquipment(selectedEquipment.filter((_, i) => i !== index))}
                      />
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

              <FighterTypeAdjustedCostsEditor
                discounts={equipmentDiscounts}
                onChange={setEquipmentDiscounts}
                equipment={equipment}
                selectEquipment={filteredEquipment}
                disabled={!gangTypeId}
              />

              <FighterTypeGangCostsEditor
                costs={gangTypeCosts}
                onChange={setGangTypeCosts}
                gangTypes={gangTypes}
                selectGangTypes={filteredGangTypes}
                affiliations={gangAffiliations}
                selectAffiliations={filteredGangAffiliations}
              />
              <FighterTypeAvailabilityEditor
                rules={availabilityRules}
                onAdd={rule => setAvailability(prev => [...(prev ?? []), rule])}
                onRemove={rule => setAvailability(prev => (prev ?? []).filter(r => r !== rule))}
                disabled={availability === null}
                fighterTypeId={selectedFighterTypeId || null}
                subtypeOptions={ruleSubtypeOptions}
                labelLists={gangScopeLists}
                selectLists={gangScopeSelectLists}
              />

              <CountLimitsEditor
                limits={countLimits}
                onChange={setCountLimits}
                disabled={false}
                helper="How many of this fighter type a gang may have. Leave the gang fields on Any for every gang; the most specific matching limit wins."
                labelLists={gangScopeLists}
                selectLists={gangScopeSelectLists}
              />

              <div>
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
          </fieldset>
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
