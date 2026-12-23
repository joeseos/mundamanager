'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { List, ListColumn, ListAction } from '@/components/ui/list';
import { CustomEquipment } from '@/app/lib/customise/custom-equipment';
import { updateCustomEquipment, deleteCustomEquipment, createCustomEquipment } from '@/app/actions/customise/custom-equipment';
import { saveCustomWeaponProfiles, getCustomWeaponProfiles } from '@/app/actions/customise/custom-weapon-profiles';
import { CustomWeaponProfiles, CustomWeaponProfile, AvailableWeapon, withoutTargetWeapon } from './custom-weapon-profiles';
import Modal from '@/components/ui/modal';
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from '@/components/ui/textarea';
import { toast } from 'sonner';
import { LuEye, LuSquarePen, LuTrash2 } from 'react-icons/lu';
import { FaRegCopy } from 'react-icons/fa';
import { FiShare2 } from 'react-icons/fi';
import { BiSolidNotepad } from 'react-icons/bi';
import { Tooltip } from '@/components/ui/tooltip';
import { renderDescriptionTooltip } from '@/components/ui/tooltip-renderers';
import { ShareCustomEquipmentModal } from './custom-shared';
import { DESCRIPTION_MAX_LENGTH } from '@/app/actions/customise/custom-constants';
import type { UserCampaign } from '@/types/campaign';
import { isBeastWargear, type EquipmentListItem, type WeaponProfile } from '@/types/equipment';
import { AvailabilityPicker, parseAvailability, combineAvailability } from '@/components/ui/availability-picker';
import { isValidTradePoints } from '@/utils/campaigns/resources';
import { beastSubtypeName, hasLethalityStatline, hasTradePoints, sameEditionForDisplay } from '@/types/edition';
import type { CustomFighterType } from '@/types/fighter';
import { createCustomFighter } from '@/app/actions/customise/custom-fighters';
import { customFighterCopyData } from './custom-fighters';

interface CustomiseEquipmentProps {
  className?: string;
  initialEquipment?: CustomEquipment[];
  /** The same user's fighter types, for the beast a beast wargear item creates. */
  customFighterTypes: CustomFighterType[];
  readOnly?: boolean;
  userId?: string;
  userCampaigns?: UserCampaign[];
  /** Edition of everything shown here, and of anything created. */
  editionSlug: string;
}

interface EquipmentCategory {
  id: string;
  category_name: string;
  edition_slug?: string | null;
}

const NO_CATEGORIES: EquipmentCategory[] = [];

type CustomWeaponProfileRow = WeaponProfile & { custom_equipment_id: string | null };
const NO_PROFILES: CustomWeaponProfileRow[] = [];

/**
 * Normalise a stored profile into the all-string form shape. lethality and traits
 * are the nullable columns, and the inputs are controlled.
 */
const toProfileInput = (profile: any): CustomWeaponProfile => ({
  ...profile,
  lethality: profile.lethality ?? '',
  traits: profile.traits ?? '',
  // Saving stores a weapon's own id when it has no target weapon; the form only holds a real target
  weapon_group_id: profile.weapon_group_id === profile.custom_equipment_id ? null : profile.weapon_group_id,
});

export function CustomiseEquipment({ className, initialEquipment = [], customFighterTypes, readOnly = false, userId, userCampaigns = [], editionSlug }: CustomiseEquipmentProps) {
  const showTradePoints = hasTradePoints(editionSlug);
  const showAvailability = !showTradePoints;
  const usesLethality = hasLethalityStatline(editionSlug);
  const [equipment, setEquipment] = useState<CustomEquipment[]>(initialEquipment);
  const [prevInitialEquipment, setPrevInitialEquipment] = useState(initialEquipment);
  if (initialEquipment !== prevInitialEquipment) {
    setPrevInitialEquipment(initialEquipment);
    setEquipment(initialEquipment);
  }
  const [isLoading, setIsLoading] = useState(false);
  const [editModalData, setEditModalData] = useState<CustomEquipment | null>(null);
  const [deleteModalData, setDeleteModalData] = useState<CustomEquipment | null>(null);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [viewModalData, setViewModalData] = useState<CustomEquipment | null>(null);
  const [copyModalData, setCopyModalData] = useState<CustomEquipment | null>(null);
  const [shareModalData, setShareModalData] = useState<CustomEquipment | null>(null);
  const [editForm, setEditForm] = useState({
    equipment_name: '',
    cost: '',
    equipment_category_id: '',
    equipment_type: 'wargear' as 'wargear' | 'weapon',
    availability_letter: 'C' as 'C' | 'R' | 'E' | 'I' | 'S',
    availability_number: 6,
    trade_points: '0',
    is_consumable: false,
    description: null as string | null,
    beast_custom_fighter_type_id: '',
  });
  const [createForm, setCreateForm] = useState({
    equipment_name: '',
    availability_letter: 'C' as 'C' | 'R' | 'E' | 'I' | 'S',
    availability_number: 6,
    cost: '',
    equipment_category_id: '',
    equipment_type: 'wargear' as 'wargear' | 'weapon',
    trade_points: '0',
    is_consumable: false,
    description: null as string | null,
    beast_custom_fighter_type_id: '',
  });
  const [createWeaponProfiles, setCreateWeaponProfiles] = useState<CustomWeaponProfile[]>([]);
  const [editWeaponProfiles, setEditWeaponProfiles] = useState<CustomWeaponProfile[]>([]);
  const [weaponProfilesModified, setWeaponProfilesModified] = useState(false);
  

  const isFormOpen = createModalOpen || !!editModalData || !!viewModalData;
  // Same request and key as Custom Trading Posts
  const { data: categories = NO_CATEGORIES } = useQuery({
    queryKey: ['equipmentCategories'],
    queryFn: async () => {
      const response = await fetch('/api/equipment/categories');
      if (!response.ok) throw new Error('Failed to fetch categories');
      return response.json() as Promise<EquipmentCategory[]>;
    },
    enabled: isFormOpen,
    staleTime: 10 * 60 * 1000,
    meta: { errorMessage: 'Failed to load equipment categories' },
  });

  // View shows the profiles grouped under the weapon (including ammunition); Copy takes the item's own
  const profilesItem = viewModalData ?? copyModalData;
  const { data: weaponProfiles = NO_PROFILES, isLoading: weaponProfilesLoading, isError: weaponProfilesFailed } = useQuery({
    queryKey: ['custom-weapon-profiles', profilesItem?.id],
    queryFn: async () => {
      const response = await fetch(`/api/custom-equipment/${profilesItem!.id}/weapon-profiles`);
      if (!response.ok) throw new Error('Failed to fetch weapon profiles');
      return response.json() as Promise<CustomWeaponProfileRow[]>;
    },
    enabled: profilesItem?.equipment_type === 'weapon',
    // Another user's profiles can change between opens
    staleTime: 0,
    meta: { errorMessage: 'Failed to load weapon profiles' },
  });
  const viewProfiles = weaponProfiles
    .filter(profile => profile.weapon_group_id === viewModalData?.id)
    .map(toProfileInput);

  // A category name repeats across editions (Grenades exists in both), so the form
  // holds the category id and resolves the name only for display and rules.
  const editionCategories = categories.filter(category =>
    sameEditionForDisplay(category.edition_slug, editionSlug)
  );
  const categoryNameOf = (categoryId: string) =>
    categories.find(category => category.id === categoryId)?.category_name ?? '';
  const isAmmunition = (categoryId: string) =>
    categoryNameOf(categoryId).toLowerCase() === 'ammunition';

  const beastTypeLabel = `${beastSubtypeName(editionSlug)} fighter type`;
  const isBeastItem = (categoryId: string) => isBeastWargear(categoryNameOf(categoryId));
  const beastTypes = customFighterTypes
    .filter(type => type.fighter_subtypes.includes(beastSubtypeName(editionSlug)))
    .sort((a, b) => (a.fighter_type ?? '').localeCompare(b.fighter_type ?? ''));
  const lacksBeastType = (form: { equipment_category_id: string; beast_custom_fighter_type_id: string }) =>
    isBeastItem(form.equipment_category_id) && !form.beast_custom_fighter_type_id;

  const renderBeastTypeField = (
    form: { equipment_category_id: string; beast_custom_fighter_type_id: string },
    onChange: (field: string, value: string) => void
  ) => isBeastItem(form.equipment_category_id) && (
    <div className="col-span-1 md:col-span-2">
      <label className="block text-sm font-medium text-muted-foreground mb-1">
        {beastTypeLabel} *
      </label>
      <select
        value={form.beast_custom_fighter_type_id}
        onChange={(e) => onChange('beast_custom_fighter_type_id', e.target.value)}
        disabled={beastTypes.length === 0}
        className="w-full p-2 border rounded-md text-base md:text-sm"
      >
        <option value="">Select fighter type</option>
        {beastTypes.map((type) => (
          <option key={type.id} value={type.id}>
            {type.fighter_type}
          </option>
        ))}
      </select>
      <p className="text-sm text-muted-foreground mt-1">
        {beastTypes.length === 0
          ? `Create the ${beastSubtypeName(editionSlug)} under Fighters first. That also creates its equipment.`
          : `Buying this equipment for a fighter also adds this ${beastSubtypeName(editionSlug)} to the gang.`}
      </p>
    </div>
  );

  const needsAvailableWeapons =
    (createModalOpen && isAmmunition(createForm.equipment_category_id)) ||
    (editModalData !== null && isAmmunition(editForm.equipment_category_id));

  const { data: availableWeapons = [] } = useQuery({
    queryKey: ['equipment', { equipment_type: 'weapon', core_equipment: false }],
    queryFn: async () => {
      const response = await fetch('/api/equipment?equipment_type=weapon&core_equipment=false');
      if (!response.ok) throw new Error('Failed to fetch equipment');
      return response.json() as Promise<EquipmentListItem[]>;
    },
    select: (data): AvailableWeapon[] => data
      .filter(item => sameEditionForDisplay(item.edition_slug, editionSlug))
      .map(item => ({
        id: item.is_custom ? item.original_id! : item.id,
        name: item.is_custom ? item.equipment_name.replace(' (Custom)', '') : item.equipment_name,
        is_custom: item.is_custom,
        category: item.equipment_category || '',
      })),
    enabled: needsAvailableWeapons,
  });

  // Handle create modal close
  const handleCreateModalClose = () => {
    setCreateModalOpen(false);
    setCreateForm({
      equipment_name: '',
      availability_letter: 'C',
      availability_number: 6,
      cost: '',
      equipment_category_id: '',
      equipment_type: 'wargear',
      trade_points: '0',
      is_consumable: false,
      description: null,
      beast_custom_fighter_type_id: '',
    });
    setCreateWeaponProfiles([]);
  };

  // Handle create form changes
  // Only ammunition has a target weapon, and its picker hides once the category changes
  const leavesAmmunition = (field: string, value: string | number | boolean, profiles: CustomWeaponProfile[]) =>
    field === 'equipment_category_id' && !isAmmunition(String(value)) && profiles.some(p => p.weapon_group_id);

  const handleCreateFormChange = (field: string, value: string | number | boolean) => {
    setCreateForm(prev => ({
      ...prev,
      [field]: value
    }));
    if (leavesAmmunition(field, value, createWeaponProfiles)) {
      setCreateWeaponProfiles(withoutTargetWeapon(createWeaponProfiles));
    }
  };

  /**
   * Blank the stats the edition does not use. They are no longer rendered, but
   * anything already typed would still be submitted — an N26 weapon saved with a
   * Damage and an Accuracy.
   */
  const profilesForEdition = (profiles: CustomWeaponProfile[]): CustomWeaponProfile[] =>
    profiles.map(profile => usesLethality
      ? { ...profile, acc_short: '', acc_long: '', damage: '', ammo: '' }
      : { ...profile, lethality: '' }
    );

  /** The cost fields, gated so a hidden one never carries a stale value. */
  const costFieldsForEdition = (form: { availability_letter: 'C' | 'R' | 'E' | 'I' | 'S'; availability_number: number; trade_points: string }) => ({
    availability: showAvailability
      ? combineAvailability(form.availability_letter, form.availability_number)
      : null,
    trade_points: showTradePoints ? form.trade_points.trim().toUpperCase() : '0',
  });

  // Handle create modal confirm
  const handleCreateModalConfirm = async () => {
    try {
      setIsLoading(true);

      const newEquipment = await createCustomEquipment({
        equipment_name: createForm.equipment_name,
        cost: parseInt(createForm.cost),
        equipment_category_id: createForm.equipment_category_id,
        equipment_type: createForm.equipment_type,
        is_consumable: createForm.is_consumable,
        description: createForm.description,
        beast_custom_fighter_type_id: createForm.beast_custom_fighter_type_id || null,
        edition_slug: editionSlug,
        ...costFieldsForEdition(createForm),
      });

      // Save weapon profiles if this is a weapon and there are profiles
      if (createForm.equipment_type === 'weapon' && createWeaponProfiles.length > 0) {
        await saveCustomWeaponProfiles(newEquipment.id, profilesForEdition(createWeaponProfiles));
      }
      
      // Add to local state
      setEquipment(prev => [...prev, newEquipment]);

      toast.success("Success", { description: "Custom equipment created successfully" });

      return true; // Return true to close modal
    } catch (error) {
      console.error('Error creating equipment:', error);
      toast.error("Error", { description: error instanceof Error ? error.message : "Failed to create equipment" });
      return false; // Return false to keep modal open
    } finally {
      setIsLoading(false);
    }
  };

  // Check if create form is valid
  const isCreateFormValid = () => {
    const costNum = parseInt(createForm.cost);
    return createForm.equipment_name.trim() !== '' &&
           createForm.cost.trim() !== '' &&
           !isNaN(costNum) &&
           costNum >= 0 &&
           createForm.equipment_category_id !== '' &&
           !lacksBeastType(createForm) &&
           (!showTradePoints || isValidTradePoints(createForm.trade_points));
  };

  // Define columns for the equipment list
  const columns: ListColumn[] = [
    {
      key: 'equipment_name',
      label: 'Name',
      align: 'left',
      width: '35%'
    },
    {
      key: 'equipment_category',
      label: 'Category',
      align: 'left',
      width: '20%',
      cellClassName: 'text-sm text-muted-foreground'
    },
    {
      key: 'equipment_type',
      label: 'Type',
      align: 'left',
      width: '10%',
      cellClassName: 'text-sm text-muted-foreground',
      render: (value) => value ? value.charAt(0).toUpperCase() + value.slice(1).toLowerCase() : '-'
    },
    {
      // N26 prices equipment in Trade Points; Availability is an N23 concept.
      key: showTradePoints ? 'trade_points' : 'availability',
      label: showTradePoints ? 'TP' : 'AL',
      align: 'right',
      width: '10%',
      cellClassName: 'text-sm text-muted-foreground'
    },
    {
      key: 'cost',
      label: 'Cost',
      align: 'right',
      width: '10%',
      cellClassName: 'text-sm text-muted-foreground',
      render: (value) => value ? String(value) : '-'
    },
    {
      key: 'description',
      label: 'Desc.',
      align: 'left',
      width: '5%',
      render: (_value, item: CustomEquipment) =>
        item.description?.trim() ? (
          <span
            className="inline-flex text-muted-foreground hover:text-foreground cursor-help"
            data-tooltip-id="custom-equipment-description-tooltip"
            data-tooltip-title={item.equipment_name}
            data-tooltip-description={item.description}
          >
            <BiSolidNotepad className="text-lg" aria-label="View equipment description" />
          </span>
        ) : null,
    },
  ];

  // Define actions for each equipment item
  const actions: ListAction[] = readOnly ? [
    {
      icon: <LuEye className="h-4 w-4" />,
      onClick: (item: CustomEquipment) => handleViewEquipment(item),
      variant: 'outline',
      size: 'sm',
      className: 'text-xs px-1.5 h-6'
    },
    {
      icon: <FaRegCopy className="h-4 w-4" />,
      onClick: (item: CustomEquipment) => handleCopyEquipment(item),
      variant: 'outline',
      size: 'sm',
      className: 'text-xs px-1.5 h-6'
    }
  ] : [
    {
      icon: <FiShare2 className="h-4 w-4" />,
      onClick: (item: CustomEquipment) => setShareModalData(item),
      variant: 'outline',
      size: 'sm',
      className: 'text-xs px-1.5 h-6'
    },
    {
      icon: <LuSquarePen className="h-4 w-4" />,
      onClick: (item: CustomEquipment) => handleEditEquipment(item),
      variant: 'outline',
      size: 'sm',
      className: 'text-xs px-1.5 h-6'
    },
    {
      icon: <LuTrash2 className="h-4 w-4" />,
      onClick: (item: CustomEquipment) => handleDeleteEquipment(item),
      variant: 'outline_remove',
      size: 'sm',
      className: 'text-xs px-1.5 h-6'
    }
  ];

  const handleViewEquipment = (equipment: CustomEquipment) => {
    setViewModalData(equipment);
    const parsed = parseAvailability(equipment.availability || 'C');
    setEditForm({
      equipment_name: equipment.equipment_name || '',
      cost: equipment.cost?.toString() || '',
      equipment_category_id: equipment.equipment_category_id || '',
      equipment_type: (equipment.equipment_type as 'wargear' | 'weapon') || 'wargear',
      availability_letter: (parsed.letter || 'C') as 'C' | 'R' | 'E' | 'I' | 'S',
      availability_number: parsed.number,
      trade_points: equipment.trade_points ?? '0',
      is_consumable: equipment.is_consumable ?? false,
      description: equipment.description || null,
      beast_custom_fighter_type_id: equipment.beast_custom_fighter_type_id ?? '',
    });
  };

  const handleEditEquipment = async (equipment: CustomEquipment) => {
    setEditModalData(equipment);
    const parsed = parseAvailability(equipment.availability || 'C');
    setEditForm({
      equipment_name: equipment.equipment_name || '',
      cost: equipment.cost?.toString() || '',
      equipment_category_id: equipment.equipment_category_id || '',
      equipment_type: (equipment.equipment_type as 'wargear' | 'weapon') || 'wargear',
      availability_letter: (parsed.letter || 'C') as 'C' | 'R' | 'E' | 'I' | 'S',
      availability_number: parsed.number,
      trade_points: equipment.trade_points ?? '0',
      is_consumable: equipment.is_consumable ?? false,
      description: equipment.description || null,
      beast_custom_fighter_type_id: equipment.beast_custom_fighter_type_id ?? '',
    });
    
    // Reset weapon profiles modification flag
    setWeaponProfilesModified(false);
    
    // Load weapon profiles if this is a weapon
    if (equipment.equipment_type === 'weapon' && equipment.id) {
      try {
        const profiles = await getCustomWeaponProfiles(equipment.id);
        setEditWeaponProfiles(profiles.map(toProfileInput));
      } catch (error) {
        console.error('Error loading weapon profiles:', error);
        setEditWeaponProfiles([]);
        }
    } else {
      setEditWeaponProfiles([]);
    }
  };

  const handleCopyEquipment = (equipment: CustomEquipment) => {
    setCopyModalData(equipment);
  };

  const handleDeleteEquipment = (equipment: CustomEquipment) => {
    setDeleteModalData(equipment);
  };

  const handleEditModalClose = () => {
    setEditModalData(null);
    setEditForm({
      equipment_name: '',
      cost: '',
      equipment_category_id: '',
      equipment_type: 'wargear',
      trade_points: '0',
      availability_letter: 'C',
      availability_number: 6,
      is_consumable: false,
      description: null,
      beast_custom_fighter_type_id: '',
    });
    setEditWeaponProfiles([]);
    setWeaponProfilesModified(false);
  };

  const handleEditWeaponProfilesChange = (profiles: CustomWeaponProfile[]) => {
    setEditWeaponProfiles(profiles);
    setWeaponProfilesModified(true);
  };

  const handleDeleteModalClose = () => {
    setDeleteModalData(null);
  };

  const handleEditModalConfirm = async () => {
    if (!editModalData) return false;

    if (showTradePoints && !isValidTradePoints(editForm.trade_points)) {
      toast.error("Error", { description: "Trade Points must be a number or E" });
      return false;
    }

    try {
      setIsLoading(true);
      
      // Call the server action to update the equipment
      const updatedEquipment = await updateCustomEquipment(editModalData.id, {
        equipment_name: editForm.equipment_name,
        cost: parseInt(editForm.cost),
        equipment_category_id: editForm.equipment_category_id,
        equipment_type: editForm.equipment_type,
        is_consumable: editForm.is_consumable,
        description: editForm.description,
        beast_custom_fighter_type_id: editForm.beast_custom_fighter_type_id || null,
        ...costFieldsForEdition(editForm),
      });

      // Handle weapon profiles based on equipment type
      if (editForm.equipment_type === 'weapon') {
        // Save weapon profiles if this is a weapon and they were modified
        const equipmentIdToUse = updatedEquipment?.id || editModalData.id;
        if (weaponProfilesModified) {
          await saveCustomWeaponProfiles(equipmentIdToUse, editWeaponProfiles);
        }
      } else if (editModalData.equipment_type === 'weapon' && editForm.equipment_type === 'wargear') {
        // Delete weapon profiles if changing from weapon to wargear
        const equipmentIdToUse = updatedEquipment?.id || editModalData.id;
        await saveCustomWeaponProfiles(equipmentIdToUse, []); // Save empty array to delete all profiles
      }

      // Update the local state with the updated equipment
      setEquipment(prev => 
        prev.map(item => 
          item.id === editModalData.id 
            ? { ...item, ...updatedEquipment }
            : item
        )
      );

      toast.success("Success", { description: "Equipment updated successfully" });

      return true; // Return true to close modal
    } catch (error) {
      console.error('Error updating equipment:', error);
      toast.error("Error", { description: error instanceof Error ? error.message : "Failed to update equipment" });
      return false; // Return false to keep modal open
    } finally {
      setIsLoading(false);
    }
  };

  const handleDeleteModalConfirm = async () => {
    if (!deleteModalData) return false;

    try {
      setIsLoading(true);
      
      // Call the server action to delete the equipment
      const result = await deleteCustomEquipment(deleteModalData.id);
      if (!result.success) throw new Error(result.error);

      // Update the local state by removing the deleted equipment
      setEquipment(prev => 
        prev.filter(item => item.id !== deleteModalData.id)
      );

      toast.success("Success", { description: "Equipment deleted successfully" });

      return true; // Return true to close modal
    } catch (error) {
      console.error('Error deleting equipment:', error);
      toast.error("Error", { description: error instanceof Error ? error.message : "Failed to delete equipment" });
      return false; // Return false to keep modal open
    } finally {
      setIsLoading(false);
    }
  };

  const handleCopyModalConfirm = async () => {
    if (!copyModalData) return false;

    try {
      setIsLoading(true);

      // Goes through the same server action as the create modal: only the server
      // can turn an edition slug into an edition_id, and it also resolves the
      // category and invalidates the cache. The copy keeps the SOURCE's edition —
      // an N26 item has N26 stats, so re-badging it with whatever the tab happens
      // to be showing would corrupt it.
      const copyData = {
        equipment_name: copyModalData.equipment_name,
        cost: copyModalData.cost,
        equipment_type: (copyModalData.equipment_type as 'wargear' | 'weapon') ?? 'wargear',
        availability: copyModalData.availability ?? null,
        trade_points: copyModalData.trade_points ?? '0',
        is_consumable: copyModalData.is_consumable ?? false,
        description: copyModalData.description,
      };
      const beastType = customFighterTypes.find(type => type.id === copyModalData.beast_custom_fighter_type_id);
      let createdEquipmentId: string;
      if (beastType) {
        // Copying the beast creates its equipment with it
        const result = await createCustomFighter({ ...customFighterCopyData(beastType), beast_equipment: copyData });
        if (!result.success) throw new Error(result.error);
        createdEquipmentId = result.beast_equipment_id!;
      } else {
        const createdEquipment = await createCustomEquipment({
          ...copyData,
          equipment_category_id: copyModalData.equipment_category_id ?? '',
          edition_slug: copyModalData.edition_slug ?? undefined,
        });
        createdEquipmentId = createdEquipment.id;
      }

      // If it's a weapon, copy the weapon profiles
      let copiedProfileCount = 0;
      if (copyModalData.equipment_type === 'weapon') {
        const ownProfiles = weaponProfiles.filter(profile => profile.custom_equipment_id === copyModalData.id);
        if (ownProfiles.length > 0) {
          copiedProfileCount = ownProfiles.length;
          // Profiles pointing at the source weapon must follow the copy; ones
          // pointing at another weapon (ammunition) keep their target.
          await saveCustomWeaponProfiles(
            createdEquipmentId,
            ownProfiles.map(profile => ({
              ...toProfileInput(profile),
              id: undefined,
              weapon_group_id: profile.weapon_group_id === copyModalData.id
                ? createdEquipmentId
                : profile.weapon_group_id,
            }))
          );
        }
      }

      // Create success message
      let successMessage = `${copyModalData.equipment_name || 'Unnamed'} has been copied to your custom equipment.`;
      if (copiedProfileCount > 0) {
        successMessage += ` (${copiedProfileCount} weapon profile${copiedProfileCount > 1 ? 's' : ''} included)`;
      }

      toast.success("Success", { description: successMessage });

      return true; // Return true to close modal
    } catch (error) {
      console.error('Error copying equipment:', error);
      toast.error("Error", { description: error instanceof Error ? error.message : "Failed to copy equipment" });
      return false; // Return false to keep modal open
    } finally {
      setIsLoading(false);
    }
  };

  const handleFormChange = async (field: string, value: string | number | boolean) => {
    setEditForm(prev => ({
      ...prev,
      [field]: value
    }));

    // If equipment type is changed to weapon, load weapon profiles
    if (field === 'equipment_type' && value === 'weapon' && editModalData?.id) {
      try {
        const profiles = await getCustomWeaponProfiles(editModalData.id);
        setEditWeaponProfiles(profiles.map(toProfileInput));
        setWeaponProfilesModified(true);
      } catch (error) {
        console.error('Error loading weapon profiles:', error);
        setEditWeaponProfiles([]);
        setWeaponProfilesModified(true);
      }
    } else if (field === 'equipment_type' && value === 'wargear') {
      // Clear weapon profiles when switching to wargear
      setEditWeaponProfiles([]);
      setWeaponProfilesModified(true);
    } else if (leavesAmmunition(field, value, editWeaponProfiles)) {
      handleEditWeaponProfilesChange(withoutTargetWeapon(editWeaponProfiles));
    }
  };

  // Sort equipment by name alphabetically
  const sortEquipment = (a: CustomEquipment, b: CustomEquipment) => {
    return (a.equipment_name ?? '').localeCompare(b.equipment_name ?? '');
  };

  const renderDescriptionField = (isReadOnly = false) => {
    const descCharCount = editForm.description?.length ?? 0;

    return (
      <div className="col-span-1 md:col-span-2">
        <label htmlFor="equipment-description" className="flex justify-between items-center text-sm font-medium mb-1">
          <span>Description</span>
          {!isReadOnly && (
            <span className={`text-sm ${descCharCount > DESCRIPTION_MAX_LENGTH ? 'text-red-500' : 'text-muted-foreground'}`}>
              {descCharCount}/{DESCRIPTION_MAX_LENGTH} characters
            </span>
          )}
        </label>
        {isReadOnly ? (
          <div className="w-full p-2 border rounded-md bg-muted min-h-20 whitespace-pre-wrap">
            {editForm.description || ''}
          </div>
        ) : (
          <Textarea
            id="equipment-description"
            className="min-h-20 resize-y"
            value={editForm.description || ''}
            onChange={(e) => {
              const value = e.target.value;
              setEditForm(prev => ({ ...prev, description: value || null }));
            }}
            placeholder="Enter description (optional)"
          />
        )}
      </div>
    );
  };

  const renderCreateDescriptionField = () => {
    const descCharCount = createForm.description?.length ?? 0;

    return (
      <div className="col-span-1 md:col-span-2">
        <label htmlFor="create-equipment-description" className="flex justify-between items-center text-sm font-medium mb-1">
          <span>Description</span>
          <span className={`text-sm ${descCharCount > DESCRIPTION_MAX_LENGTH ? 'text-red-500' : 'text-muted-foreground'}`}>
            {descCharCount}/{DESCRIPTION_MAX_LENGTH} characters
          </span>
        </label>
        <Textarea
          id="create-equipment-description"
          className="min-h-20 resize-y"
          value={createForm.description || ''}
          onChange={(e) => {
            const value = e.target.value;
            setCreateForm(prev => ({ ...prev, description: value || null }));
          }}
          placeholder="Enter description (optional)"
        />
      </div>
    );
  };

  return (
    <div className={className}>
      <List<CustomEquipment>
        title="Equipment"
        items={equipment}
        columns={columns}
        actions={actions}
        onAdd={readOnly ? undefined : () => setCreateModalOpen(true)}
        addButtonText="Create"
        emptyMessage="No custom equipment created yet."
        isLoading={isLoading}
        sortBy={sortEquipment}
      />

      {editModalData && (
        <Modal
          title="Edit Equipment"
          width="2xl"
          content={
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Equipment Name *
                  </label>
                  <input
                    type="text"
                    value={editForm.equipment_name}
                    onChange={(e) => handleFormChange('equipment_name', e.target.value)}
                    className="w-full p-2 border rounded-md text-base md:text-sm"
                    placeholder="Enter equipment name"
                  />
                </div>
                
                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Equipment Type *
                  </label>
                  <select
                    value={editForm.equipment_type}
                    onChange={(e) => handleFormChange('equipment_type', e.target.value as 'wargear' | 'weapon')}
                    className="w-full p-2 border rounded-md text-base md:text-sm"
                  >
                    <option value="wargear">Wargear</option>
                    <option value="weapon">Weapon</option>
                  </select>
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Category *
                  </label>
                  <select
                    value={editForm.equipment_category_id}
                    onChange={(e) => handleFormChange('equipment_category_id', e.target.value)}
                    disabled={!!editModalData.beast_custom_fighter_type_id}
                    className="w-full p-2 border rounded-md text-base md:text-sm"
                  >
                    <option value="">Select category</option>
                    {editionCategories.map((category) => (
                      <option key={category.id} value={category.id}>
                        {category.category_name}
                      </option>
                    ))}
                  </select>
                </div>

                {renderBeastTypeField(editForm, handleFormChange)}

                {showAvailability ? (
                  <AvailabilityPicker
                    label="Availability *"
                    letter={editForm.availability_letter}
                    number={editForm.availability_number}
                    onLetterChange={(v) => handleFormChange('availability_letter', v)}
                    onNumberChange={(v) => handleFormChange('availability_number', v)}
                  />
                ) : (
                  <div>
                    <label className="block text-sm font-medium text-muted-foreground mb-1">
                      Trade Points *
                    </label>
                    <input
                      type="text"
                      value={editForm.trade_points}
                      onChange={(e) => handleFormChange('trade_points', e.target.value)}
                      className="w-full p-2 border rounded-md text-base md:text-sm"
                      placeholder="e.g. 2 or E"
                    />
                  </div>
                )}

                <div className="col-span-1 md:col-span-2">
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Cost *
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={editForm.cost}
                    onChange={(e) => {
                      const val = e.target.value;
                      // Allow empty string or digits only
                      if (/^\d*$/.test(val)) {
                        handleFormChange('cost', val);
                      }
                    }}
                    className="w-full p-2 border rounded-md [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                    placeholder="Enter cost"
                  />
                </div>

                <div className="col-span-1 md:col-span-2">
                  <label className="flex items-start space-x-2">
                    <Checkbox
                      checked={editForm.is_consumable}
                      onCheckedChange={(checked) => handleFormChange('is_consumable', checked === true)}
                      className="mt-1"
                    />
                    <div>
                      <span className="text-sm font-medium text-muted-foreground">Consumable</span>
                      <p className="text-sm text-muted-foreground mt-1">
                        Can be consumed by the fighter (e.g. chem-alchemy, Limited ammo).
                      </p>
                    </div>
                  </label>
                </div>

                {renderDescriptionField()}

                {/* Weapon Profiles Section */}
                {editForm.equipment_type === 'weapon' && (
                  <div className="col-span-1 md:col-span-2 pt-4 border-t">
                    <CustomWeaponProfiles
                      profiles={editWeaponProfiles}
                      onProfilesChange={handleEditWeaponProfilesChange}
                      availableWeapons={availableWeapons}
                      usesLethality={usesLethality}
                      showTargetWeapon={isAmmunition(editForm.equipment_category_id)}
                    />
                  </div>
                )}
              </div>
            </div>
          }
          onClose={handleEditModalClose}
          onConfirm={handleEditModalConfirm}
          confirmText="Save Changes"
          confirmDisabled={!editForm.equipment_name.trim() || !editForm.cost.trim() || isNaN(parseInt(editForm.cost)) || lacksBeastType(editForm)}
        />
      )}

      {viewModalData && (
        <Modal
          title="View Equipment"
          width="2xl"
          content={
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Equipment Name
                  </label>
                  <div className="w-full p-2 border rounded-md bg-muted">
                    {editForm.equipment_name}
                  </div>
                </div>
                
                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Equipment Type
                  </label>
                  <div className="w-full p-2 border rounded-md bg-muted">
                    {editForm.equipment_type === 'wargear' ? 'Wargear' : 'Weapon'}
                  </div>
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Category
                  </label>
                  <div className="w-full p-2 border rounded-md bg-muted">
                    {categoryNameOf(editForm.equipment_category_id)}
                  </div>
                </div>

                {isBeastItem(editForm.equipment_category_id) && (
                  <div>
                    <label className="block text-sm font-medium text-muted-foreground mb-1">
                      {beastTypeLabel}
                    </label>
                    <div className="w-full p-2 border rounded-md bg-muted">
                      {beastTypes.find(type => type.id === editForm.beast_custom_fighter_type_id)?.fighter_type ?? 'None'}
                    </div>
                  </div>
                )}

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Cost
                  </label>
                  <div className="w-full p-2 border rounded-md bg-muted">
                    {editForm.cost}
                  </div>
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    {showTradePoints ? 'Trade Points' : 'Availability'}
                  </label>
                  <div className="w-full p-2 border rounded-md bg-muted">
                    {showTradePoints
                      ? editForm.trade_points
                      : `${editForm.availability_letter}${editForm.availability_number}`}
                  </div>
                </div>

                {renderDescriptionField(true)}
              </div>

              {editForm.equipment_type === 'weapon' && (
                <div className="mt-4">
                  <label className="block text-sm font-medium text-muted-foreground mb-2">
                    Weapon Profiles
                  </label>
                  <div className="space-y-2">
                    {viewProfiles.map((profile, index) => (
                      <div key={index} className="p-3 border rounded-md bg-muted">
                        <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-sm">
                          <div>
                            <span className="font-medium">Name:</span> {profile.profile_name}
                          </div>
                          <div>
                            <span className="font-medium">Range:</span> {profile.range_short} / {profile.range_long}
                          </div>
                          {!usesLethality && (
                            <div>
                              <span className="font-medium">Accuracy:</span> {profile.acc_short} / {profile.acc_long}
                            </div>
                          )}
                          <div>
                            <span className="font-medium">Strength:</span> {profile.strength}
                          </div>
                          <div>
                            <span className="font-medium">AP:</span> {profile.ap}
                          </div>
                          {usesLethality ? (
                            <div>
                              <span className="font-medium">Lethality:</span> {profile.lethality}
                            </div>
                          ) : (
                            <>
                              <div>
                                <span className="font-medium">Damage:</span> {profile.damage}
                              </div>
                              <div>
                                <span className="font-medium">Ammo:</span> {profile.ammo}
                              </div>
                            </>
                          )}
                          <div className="md:col-span-2">
                            <span className="font-medium">Traits:</span> {profile.traits || 'None'}
                          </div>
                        </div>
                      </div>
                    ))}
                    {!weaponProfilesLoading && viewProfiles.length === 0 && (
                      <div className="p-3 border rounded-md bg-muted text-center text-muted-foreground">
                        No weapon profiles defined
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          }
          onClose={() => setViewModalData(null)}
          hideCancel={true}
        />
      )}

      {deleteModalData && (
        <Modal
          title="Delete Custom Equipment"
          content={
            <div className="space-y-4">
              <p>Are you sure you want to delete <strong>{deleteModalData.equipment_name}</strong>?</p>
              <p className="text-sm text-red-600">
                <strong>Warning:</strong>{' '}
                {deleteModalData.beast_custom_fighter_type_id
                  ? `The ${beastTypeLabel} it adds will also be deleted, unless a fighter or other equipment still uses it.`
                  : 'This equipment will be removed from all fighters that currently have it equipped.'}
              </p>
            </div>
          }
          onClose={handleDeleteModalClose}
          onConfirm={handleDeleteModalConfirm}
          confirmText="Delete"
        />
      )}

      {copyModalData && (
        <Modal
          title="Copy Custom Asset"
          content={
            <div className="space-y-4">
              <p>Do you want to copy the custom asset <strong>&quot;{copyModalData.equipment_name}&quot;</strong> into your own profile?</p>
              <p className="text-sm text-muted-foreground">
                This will create a copy of the equipment in your custom equipment list
                {copyModalData.beast_custom_fighter_type_id && `, and of its ${beastSubtypeName(editionSlug)} in your custom fighters list`}.
              </p>
            </div>
          }
          onClose={() => setCopyModalData(null)}
          onConfirm={handleCopyModalConfirm}
          confirmText="Copy Custom Asset"
          confirmDisabled={weaponProfilesLoading || weaponProfilesFailed}
        />
      )}

      {createModalOpen && (
        <Modal
          title="Create Custom Equipment"
          width="2xl"
          content={
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Equipment Name *
                  </label>
                  <input
                    type="text"
                    value={createForm.equipment_name}
                    onChange={(e) => handleCreateFormChange('equipment_name', e.target.value)}
                    className="w-full p-2 border rounded-md text-base md:text-sm"
                    placeholder="Enter equipment name"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Equipment Type *
                  </label>
                  <select
                    value={createForm.equipment_type}
                    onChange={(e) => handleCreateFormChange('equipment_type', e.target.value as 'wargear' | 'weapon')}
                    className="w-full p-2 border rounded-md text-base md:text-sm"
                  >
                    <option value="wargear">Wargear</option>
                    <option value="weapon">Weapon</option>
                  </select>
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Category *
                  </label>
                  <select
                    value={createForm.equipment_category_id}
                    onChange={(e) => handleCreateFormChange('equipment_category_id', e.target.value)}
                    className="w-full p-2 border rounded-md text-base md:text-sm"
                  >
                    <option value="">Select category</option>
                    {editionCategories.map((category) => (
                      <option key={category.id} value={category.id}>
                        {category.category_name}
                      </option>
                    ))}
                  </select>
                </div>

                {renderBeastTypeField(createForm, handleCreateFormChange)}

                {showAvailability ? (
                  <AvailabilityPicker
                    label="Availability *"
                    letter={createForm.availability_letter}
                    number={createForm.availability_number}
                    onLetterChange={(v) => handleCreateFormChange('availability_letter', v)}
                    onNumberChange={(v) => handleCreateFormChange('availability_number', v)}
                  />
                ) : (
                  <div>
                    <label className="block text-sm font-medium text-muted-foreground mb-1">
                      Trade Points *
                    </label>
                    <input
                      type="text"
                      value={createForm.trade_points}
                      onChange={(e) => handleCreateFormChange('trade_points', e.target.value)}
                      className="w-full p-2 border rounded-md text-base md:text-sm"
                      placeholder="e.g. 2 or E"
                    />
                  </div>
                )}

                <div className="col-span-1 md:col-span-2">
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Cost *
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={createForm.cost}
                    onChange={(e) => {
                      const val = e.target.value;
                      // Allow empty string or digits only
                      if (/^\d*$/.test(val)) {
                        handleCreateFormChange('cost', val);
                      }
                    }}
                    className="w-full p-2 border rounded-md [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                    placeholder="Enter cost"
                  />
                </div>

                <div className="col-span-1 md:col-span-2">
                  <label className="flex items-start space-x-2">
                    <Checkbox
                      checked={createForm.is_consumable}
                      onCheckedChange={(checked) => handleCreateFormChange('is_consumable', checked === true)}
                      className="mt-1"
                    />
                    <div>
                      <span className="text-sm font-medium text-muted-foreground">Consumable</span>
                      <p className="text-sm text-muted-foreground mt-1">
                        Can be consumed by the fighter (e.g. chem-alchemy, Limited ammo).
                      </p>
                    </div>
                  </label>
                </div>

                {renderCreateDescriptionField()}

                {/* Weapon Profiles Section */}
                {createForm.equipment_type === 'weapon' && (
                  <div className="col-span-1 md:col-span-2 pt-4 border-t">
                    <CustomWeaponProfiles
                      profiles={createWeaponProfiles}
                      onProfilesChange={setCreateWeaponProfiles}
                      availableWeapons={availableWeapons}
                      usesLethality={usesLethality}
                      showTargetWeapon={isAmmunition(createForm.equipment_category_id)}
                    />
                  </div>
                )}
              </div>
            </div>
          }
          onClose={handleCreateModalClose}
          onConfirm={handleCreateModalConfirm}
          confirmText="Create Equipment"
          confirmDisabled={!isCreateFormValid() || isLoading}
        />
      )}

      {shareModalData && userId && (
        <ShareCustomEquipmentModal
          equipment={shareModalData}
          userCampaigns={userCampaigns}
          onClose={() => setShareModalData(null)}
        />
      )}

      <Tooltip
        id="custom-equipment-description-tooltip"
        place="top"
        className="bg-neutral-900! text-white! text-xs! z-[2000]!"
        delayHide={100}
        clickable={true}
        render={renderDescriptionTooltip}
        style={{
          padding: '6px',
          width: '24rem',
          maxWidth: '90vw',
          maxHeight: '60vh',
        }}
      />
    </div>
  );
}
