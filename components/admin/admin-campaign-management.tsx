'use client';

import { useCallback, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { hasParentGangType, type GangTypeWithParent } from '@/utils/gangTypeVariants';
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Combobox } from "@/components/ui/combobox";
import { toast } from 'sonner';
import { HiX } from "react-icons/hi";
import Modal from '@/components/ui/modal';
import type { CampaignType } from '@/types/campaign';
import { EditionSelect } from '@/components/edition-select';
import {
  AdminPortraitForm,
  type PortraitFormHandle,
  type PortraitFormState,
} from '@/components/admin/admin-portrait-form';
import { NameListInput } from '@/components/admin/name-list-input';
import { isDiceAmount } from '@/utils/dice';

enum OperationType {
  POST = 'POST',
  UPDATE = 'UPDATE'
}

type CategoryType = 'campaign-types' | 'territories' | 'triumphs' | 'portraits';

interface Territory {
  id: string;
  territory_name: string;
  campaign_type_id?: string | null;
  playing_card?: string | null;
  credits?: number | null;
  controlled_gang_type_id?: string | null;
  controlled_credits?: number | null;
  edition_id?: string | null;
}

interface GangType extends GangTypeWithParent {
  edition_id?: string | null;
}

interface CampaignTriumph {
  id: string;
  triumph: string;
  criteria: string;
  campaign_type_id: string;
  created_at: string;
  updated_at?: string | null;
}

interface TradingPostType {
  id: string;
  trading_post_name: string;
}

interface AdminCampaignManagementModalProps {
  onClose: () => void;
}

const CARD_RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const CARD_SUITS = ['♦️', '♠️', '♥️', '♣️'];
const NONE_CARD_VALUE = '__none__';
const territoryCardOptions = [
  { value: NONE_CARD_VALUE, label: 'None' },
  ...CARD_SUITS.flatMap((suit) =>
    CARD_RANKS.map((rank) => ({
      value: `${rank}${suit}`,
      label: `${rank}${suit}`
    }))
  )
];

const EMPTY_PORTRAIT_STATE: PortraitFormState = {
  canSave: false,
  canDelete: false,
  hasSelection: false,
  isBusy: false,
  pendingAction: null,
  isCreateMode: false,
};

export function AdminCampaignManagementModal({ onClose }: AdminCampaignManagementModalProps) {
  
  
  const queryClient = useQueryClient();
  const portraitFormRef = useRef<PortraitFormHandle>(null);
  const [portraitState, setPortraitState] = useState<PortraitFormState>(EMPTY_PORTRAIT_STATE);
  const handlePortraitState = useCallback((state: PortraitFormState) => {
    setPortraitState(state);
  }, []);

  // Category selection
  const [selectedCategory, setSelectedCategory] = useState<CategoryType>('campaign-types');

  // Edition is the top-level filter for every category: only rows of the chosen
  // edition are offered, and created/saved rows keep that edition
  const [editionId, setEditionId] = useState('');

  // Submission loading state
  const [isSubmitting, setIsSubmitting] = useState(false);

  const { data: campaignTypes = [], isLoading: isLoadingCampaignTypes } = useQuery<CampaignType[]>({
    queryKey: ['admin-campaign-types'],
    queryFn: async () => {
      const response = await fetch('/api/admin/campaign-types');
      if (!response.ok) throw new Error('Failed to fetch campaign types');
      return response.json();
    },
    staleTime: 5 * 60 * 1000,
  });

  const { data: territories = [], isLoading: isLoadingTerritories } = useQuery<Territory[]>({
    queryKey: ['admin-territories'],
    queryFn: async () => {
      const response = await fetch('/api/admin/territories');
      if (!response.ok) throw new Error('Failed to fetch territories');
      return response.json();
    },
    staleTime: 5 * 60 * 1000,
  });

  const { data: triumphs = [], isLoading: isLoadingTriumphs } = useQuery<CampaignTriumph[]>({
    queryKey: ['admin-campaign-triumphs'],
    queryFn: async () => {
      const response = await fetch('/api/admin/campaign-triumphs');
      if (!response.ok) throw new Error('Failed to fetch triumphs');
      return response.json();
    },
    staleTime: 5 * 60 * 1000,
  });

  const { data: tradingPostTypes = [] } = useQuery<TradingPostType[]>({
    queryKey: ['admin-trading-post-types'],
    queryFn: async () => {
      const response = await fetch('/api/admin/equipment/trading-post-types');
      if (!response.ok) throw new Error('Failed to fetch trading post types');
      return response.json();
    },
    staleTime: 5 * 60 * 1000,
  });

  const { data: gangTypes = [] } = useQuery<GangType[]>({
    // detailed=1 carries parent_gang_type_id, so only houses are offered
    queryKey: ['admin-gang-types', 'detailed'],
    queryFn: async () => {
      const response = await fetch('/api/admin/gang-types?detailed=1');
      if (!response.ok) throw new Error('Failed to fetch gang types');
      return response.json();
    },
    staleTime: 5 * 60 * 1000,
    enabled: selectedCategory === 'territories',
  });

  const isLoading = isLoadingCampaignTypes || isLoadingTerritories || isLoadingTriumphs || isSubmitting;
  
  // Campaign Types form state
  const [selectedCampaignTypeId, setSelectedCampaignTypeId] = useState('');
  const [campaignTypeName, setCampaignTypeName] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const [isCreateModeCampaignType, setIsCreateModeCampaignType] = useState(false);
  
  // Relationship management for campaign types
  const [relatedTerritories, setRelatedTerritories] = useState<Territory[]>([]);
  const [relatedTriumphs, setRelatedTriumphs] = useState<CampaignTriumph[]>([]);
  const [relatedTradingPostIds, setRelatedTradingPostIds] = useState<string[]>([]);
  const [campaignTypeResources, setCampaignTypeResources] = useState<string[]>([]);
  const [campaignTypePhases, setCampaignTypePhases] = useState<string[]>([]);
  const [campaignTypeSideJobRewards, setCampaignTypeSideJobRewards] = useState<NonNullable<CampaignType['side_job_rewards']>>([]);
  const [showAddTerritoryModal, setShowAddTerritoryModal] = useState(false);
  const [showAddTriumphModal, setShowAddTriumphModal] = useState(false);
  const [showAddTradingPostModal, setShowAddTradingPostModal] = useState(false);
  const [selectedTerritoryToAdd, setSelectedTerritoryToAdd] = useState('');
  const [selectedTriumphToAdd, setSelectedTriumphToAdd] = useState('');
  const [selectedTradingPostToAdd, setSelectedTradingPostToAdd] = useState('');
  
  // Territories form state
  const [selectedTerritoryId, setSelectedTerritoryId] = useState('');
  const [territoryName, setTerritoryName] = useState('');
  const [territoryCampaignTypeId, setTerritoryCampaignTypeId] = useState('');
  const [territoryCardValue, setTerritoryCardValue] = useState('');
  const [territoryCredits, setTerritoryCredits] = useState('');
  const [territoryControlledGangTypeId, setTerritoryControlledGangTypeId] = useState('');
  const [territoryControlledCredits, setTerritoryControlledCredits] = useState('');
  const [isCreateModeTerritory, setIsCreateModeTerritory] = useState(false);
  
  // Triumphs form state
  const [selectedTriumphId, setSelectedTriumphId] = useState('');
  const [triumphName, setTriumphName] = useState('');
  const [triumphCriteria, setTriumphCriteria] = useState('');
  const [triumphCampaignTypeId, setTriumphCampaignTypeId] = useState('');
  const [isCreateModeTriumph, setIsCreateModeTriumph] = useState(false);

  const resetForms = () => {
    setSelectedCampaignTypeId('');
    setCampaignTypeName('');
    setImageUrl('');
    setIsCreateModeCampaignType(false);
    setRelatedTerritories([]);
    setRelatedTriumphs([]);
    setRelatedTradingPostIds([]);
    setCampaignTypeResources([]);
    setCampaignTypePhases([]);
    setCampaignTypeSideJobRewards([]);

    setSelectedTerritoryId('');
    setTerritoryName('');
    setTerritoryCampaignTypeId('');
    setTerritoryCardValue('');
    setTerritoryCredits('');
    setTerritoryControlledGangTypeId('');
    setTerritoryControlledCredits('');
    setIsCreateModeTerritory(false);

    setSelectedTriumphId('');
    setTriumphName('');
    setTriumphCriteria('');
    setTriumphCampaignTypeId('');
    setIsCreateModeTriumph(false);
  };

  const handleCategoryChange = (category: CategoryType) => {
    setSelectedCategory(category);
    resetForms();
  };

  const handleEditionChange = (newEditionId: string) => {
    setEditionId(newEditionId);
    resetForms();
  };

  const [prevRelatedKey, setPrevRelatedKey] = useState('');
  const relatedKey = `${selectedCampaignTypeId}:${isCreateModeCampaignType}:${territories.length}:${triumphs.length}`;
  if (relatedKey !== prevRelatedKey) {
    setPrevRelatedKey(relatedKey);
    if (selectedCampaignTypeId && !isCreateModeCampaignType) {
      setRelatedTerritories(territories.filter(t => t.campaign_type_id === selectedCampaignTypeId));
      setRelatedTriumphs(triumphs.filter(t => t.campaign_type_id === selectedCampaignTypeId));
    } else {
      setRelatedTerritories([]);
      setRelatedTriumphs([]);
    }
  }

  const filteredCampaignTypes = editionId
    ? campaignTypes.filter(ct => ct.edition_id === editionId)
    : campaignTypes;
  const filteredCampaignTypeIds = new Set(filteredCampaignTypes.map(ct => ct.id));

  const filteredTerritories = editionId
    ? territories.filter(t => t.edition_id === editionId)
    : territories;

  // Triumphs have no edition of their own; they follow their campaign type's
  const filteredTriumphs = triumphs.filter(t => filteredCampaignTypeIds.has(t.campaign_type_id));

  const invalidateAllData = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: ['admin-campaign-types'] }),
    queryClient.invalidateQueries({ queryKey: ['admin-territories'] }),
    queryClient.invalidateQueries({ queryKey: ['admin-campaign-triumphs'] }),
  ]);

  // Campaign Types handlers
  const handleCampaignTypeSelect = (id: string) => {
    setSelectedCampaignTypeId(id);
    setIsCreateModeCampaignType(false);
    const selected = campaignTypes.find(ct => ct.id === id);
    if (selected) {
      setCampaignTypeName(selected.campaign_type_name ?? '');
      setImageUrl(selected.image_url || '');
      setRelatedTradingPostIds(selected.trading_posts || []);
      setCampaignTypeResources(selected.campaign_type_resources?.map(r => r.resource_name) ?? []);
      setCampaignTypePhases(selected.phases ?? []);
      setCampaignTypeSideJobRewards(selected.side_job_rewards ?? []);
    }
  };

  const handleCreateNewCampaignType = () => {
    setSelectedCampaignTypeId('');
    setCampaignTypeName('');
    setImageUrl('');
    setIsCreateModeCampaignType(true);
    setRelatedTerritories([]);
    setRelatedTriumphs([]);
    setRelatedTradingPostIds([]);
    setCampaignTypeResources([]);
    setCampaignTypePhases([]);
    setCampaignTypeSideJobRewards([]);
  };

  const handleSubmitCampaignType = async (operation: OperationType) => {
    if ((operation === OperationType.POST || operation === OperationType.UPDATE) && !campaignTypeName.trim()) {
      toast.error("Campaign type name is required");
      return;
    }

    // Only the phases and resources the type still has, and the fields filled in.
    const sideJobRewards = campaignTypeSideJobRewards.filter((reward) =>
      reward.amount.trim() &&
      campaignTypePhases.includes(reward.phase) &&
      (reward.resource_name === null || campaignTypeResources.includes(reward.resource_name))
    );
    if (sideJobRewards.some((reward) => !isDiceAmount(reward.amount.trim().toUpperCase().replace(/X/g, 'x')))) {
      toast.error("Side Job rewards must be a number or dice, such as 20, D3 or D3x10");
      return;
    }

    setIsSubmitting(true);
    try {
      let url = '/api/admin/campaign-types';
      let method: string;
      let body: string | undefined;

      switch (operation) {
        case OperationType.POST:
          method = 'POST';
          body = JSON.stringify({
            campaign_type_name: campaignTypeName.trim(),
            image_url: imageUrl.trim() || null,
            trading_posts: relatedTradingPostIds.length > 0 ? relatedTradingPostIds : null,
            edition_id: editionId || null,
            resources: campaignTypeResources,
            phases: campaignTypePhases,
            side_job_rewards: sideJobRewards
          });
          break;
        case OperationType.UPDATE:
          method = 'PATCH';
          body = JSON.stringify({
            id: selectedCampaignTypeId,
            campaign_type_name: campaignTypeName.trim(),
            image_url: imageUrl.trim() || null,
            trading_posts: relatedTradingPostIds.length > 0 ? relatedTradingPostIds : null,
            edition_id: editionId || null,
            resources: campaignTypeResources,
            phases: campaignTypePhases,
            side_job_rewards: sideJobRewards
          });
          break;
        default:
          throw new Error('Invalid operation');
      }

      const response = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
        },
        body,
      });

      if (!response.ok) {
        throw new Error(`Failed to ${operation === OperationType.POST ? 'create' : 'update'} campaign type`);
      }

      const savedCampaignType = await response.json();
      const campaignTypeId = savedCampaignType.id || selectedCampaignTypeId;
      
      // Update relationships for territories and triumphs
      // For POST: relationships can be set after creation if any were selected
      // For UPDATE: we always update relationships based on current selections
      if (campaignTypeId && (operation === OperationType.UPDATE || (operation === OperationType.POST && (relatedTerritories.length > 0 || relatedTriumphs.length > 0)))) {
        // Update territories: set campaign_type_id for related, remove for unselected
        const relatedTerritoryIds = relatedTerritories.map(t => t.id);
        
        // Territories to add relationship to
        const territoriesToAdd = relatedTerritoryIds.filter(id => {
          const territory = territories.find(t => t.id === id);
          return territory && territory.campaign_type_id !== campaignTypeId;
        });
        
        // Territories to remove relationship from (were related but now removed)
        const territoriesToRemove = territories
          .filter(t => t.campaign_type_id === campaignTypeId && !relatedTerritoryIds.includes(t.id))
          .map(t => t.id);
        
        // Update territories
        for (const territoryId of territoriesToAdd) {
          const territoryResponse = await fetch('/api/admin/territories', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: territoryId, campaign_type_id: campaignTypeId })
          });
          
          if (!territoryResponse.ok) {
            const error = await territoryResponse.json();
            throw new Error(`Failed to update territory relationship: ${error.error || 'Unknown error'}`);
          }
        }
        
        for (const territoryId of territoriesToRemove) {
          const territoryResponse = await fetch('/api/admin/territories', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: territoryId, campaign_type_id: null })
          });
          
          if (!territoryResponse.ok) {
            const error = await territoryResponse.json();
            throw new Error(`Failed to remove territory relationship: ${error.error || 'Unknown error'}`);
          }
        }
        
        // Update triumphs: set campaign_type_id for related
        const relatedTriumphIds = relatedTriumphs.map(t => t.id);
        
        // Triumphs to add relationship to
        const triumphsToAdd = relatedTriumphIds.filter(id => {
          const triumph = triumphs.find(t => t.id === id);
          return triumph && triumph.campaign_type_id !== campaignTypeId;
        });
        
        // Update triumphs
        for (const triumphId of triumphsToAdd) {
          const triumphResponse = await fetch('/api/admin/campaign-triumphs', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: triumphId, campaign_type_id: campaignTypeId })
          });
          
          if (!triumphResponse.ok) {
            const error = await triumphResponse.json();
            throw new Error(`Failed to update triumph relationship: ${error.error || 'Unknown error'}`);
          }
        }
        
        // Note: We don't remove campaign_type_id from triumphs as they require it
        // If a triumph is removed from the list, it should be reassigned to another campaign type manually
      }

      toast.success(`Campaign type ${operation === OperationType.POST ? 'created' : 'updated'} successfully`);

      await invalidateAllData();

      if (operation === OperationType.POST && campaignTypeId) {
        setSelectedCampaignTypeId(campaignTypeId);
        setIsCreateModeCampaignType(false);
      }
    } catch (error) {
      console.error(`Error executing ${operation} operation:`, error);
      toast.error(error instanceof Error ? error.message : `Failed to ${operation === OperationType.POST ? 'create' : 'update'} campaign type`);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Territories handlers
  const handleTerritorySelect = (id: string) => {
    setSelectedTerritoryId(id);
    setIsCreateModeTerritory(false);
    const selected = territories.find(t => t.id === id);
    if (selected) {
      setTerritoryName(selected.territory_name);
      setTerritoryCampaignTypeId(selected.campaign_type_id || '');
      setTerritoryCardValue(selected.playing_card || '');
      setTerritoryCredits(selected.credits?.toString() ?? '');
      setTerritoryControlledGangTypeId(selected.controlled_gang_type_id ?? '');
      setTerritoryControlledCredits(selected.controlled_credits?.toString() ?? '');
    }
  };

  const handleCreateNewTerritory = () => {
    setSelectedTerritoryId('');
    setTerritoryName('');
    setTerritoryCampaignTypeId('');
    setTerritoryCardValue('');
    setTerritoryCredits('');
    setTerritoryControlledGangTypeId('');
    setTerritoryControlledCredits('');
    setIsCreateModeTerritory(true);
  };

  const handleSubmitTerritory = async (operation: OperationType) => {
    if ((operation === OperationType.POST || operation === OperationType.UPDATE) && !territoryName.trim()) {
      toast.error("Territory name is required");
      return;
    }

    setIsSubmitting(true);
    try {
      let url = '/api/admin/territories';
      let method: string;
      let body: string | undefined;

      switch (operation) {
        case OperationType.POST:
          method = 'POST';
          body = JSON.stringify({
            territory_name: territoryName.trim(),
            campaign_type_id: territoryCampaignTypeId || null,
            playing_card: territoryCardValue.trim() || null,
            credits: territoryCredits.trim() === '' ? null : Number(territoryCredits),
            controlled_gang_type_id: territoryControlledGangTypeId || null,
            controlled_credits: territoryControlledCredits.trim() === '' ? null : Number(territoryControlledCredits),
            edition_id: editionId || null
          });
          break;
        case OperationType.UPDATE:
          method = 'PATCH';
          body = JSON.stringify({
            id: selectedTerritoryId,
            territory_name: territoryName.trim(),
            campaign_type_id: territoryCampaignTypeId || null,
            playing_card: territoryCardValue.trim() || null,
            credits: territoryCredits.trim() === '' ? null : Number(territoryCredits),
            controlled_gang_type_id: territoryControlledGangTypeId || null,
            controlled_credits: territoryControlledCredits.trim() === '' ? null : Number(territoryControlledCredits),
            edition_id: editionId || null
          });
          break;
        default:
          throw new Error('Invalid operation');
      }

      const response = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
        },
        body,
      });

      if (!response.ok) {
        throw new Error(`Failed to ${operation === OperationType.POST ? 'create' : 'update'} territory`);
      }

      const savedTerritory = await response.json() as Territory;
      toast.success(`Territory ${operation === OperationType.POST ? 'created' : 'updated'} successfully`);

      await invalidateAllData();

      if (operation === OperationType.POST && savedTerritory?.id) {
        setSelectedTerritoryId(savedTerritory.id);
        setIsCreateModeTerritory(false);
      }
    } catch (error) {
      console.error(`Error executing ${operation} operation:`, error);
      toast.error(error instanceof Error ? error.message : `Failed to ${operation === OperationType.POST ? 'create' : 'update'} territory`);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Triumphs handlers
  const handleTriumphSelect = (id: string) => {
    setSelectedTriumphId(id);
    setIsCreateModeTriumph(false);
    const selected = triumphs.find(t => t.id === id);
    if (selected) {
      setTriumphName(selected.triumph);
      setTriumphCriteria(selected.criteria);
      setTriumphCampaignTypeId(selected.campaign_type_id);
    }
  };

  const handleCreateNewTriumph = () => {
    setSelectedTriumphId('');
    setTriumphName('');
    setTriumphCriteria('');
    setTriumphCampaignTypeId('');
    setIsCreateModeTriumph(true);
  };

  const handleSubmitTriumph = async (operation: OperationType) => {
    if ((operation === OperationType.POST || operation === OperationType.UPDATE) && 
        (!triumphName.trim() || !triumphCriteria.trim() || !triumphCampaignTypeId)) {
      toast.error("Triumph name, criteria, and campaign type are required");
      return;
    }

    setIsSubmitting(true);
    try {
      let url = '/api/admin/campaign-triumphs';
      let method: string;
      let body: string | undefined;

      switch (operation) {
        case OperationType.POST:
          method = 'POST';
          body = JSON.stringify({
            triumph: triumphName.trim(),
            criteria: triumphCriteria.trim(),
            campaign_type_id: triumphCampaignTypeId
          });
          break;
        case OperationType.UPDATE:
          method = 'PATCH';
          body = JSON.stringify({
            id: selectedTriumphId,
            triumph: triumphName.trim(),
            criteria: triumphCriteria.trim(),
            campaign_type_id: triumphCampaignTypeId
          });
          break;
        default:
          throw new Error('Invalid operation');
      }

      const response = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
        },
        body,
      });

      if (!response.ok) {
        throw new Error(`Failed to ${operation === OperationType.POST ? 'create' : 'update'} triumph`);
      }

      const savedTriumph = await response.json() as CampaignTriumph;
      toast.success(`Triumph ${operation === OperationType.POST ? 'created' : 'updated'} successfully`);

      await invalidateAllData();

      if (operation === OperationType.POST && savedTriumph?.id) {
        setSelectedTriumphId(savedTriumph.id);
        setIsCreateModeTriumph(false);
      }
    } catch (error) {
      console.error(`Error executing ${operation} operation:`, error);
      toast.error(error instanceof Error ? error.message : `Failed to ${operation === OperationType.POST ? 'create' : 'update'} triumph`);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Relationship management handlers
  const availableTerritories = filteredTerritories.filter(t =>
    !relatedTerritories.some(rt => rt.id === t.id)
  );

  const availableTriumphs = filteredTriumphs.filter(t =>
    !relatedTriumphs.some(rt => rt.id === t.id)
  );

  const handleAddTerritory = () => {
    if (selectedTerritoryToAdd) {
      const territory = territories.find(t => t.id === selectedTerritoryToAdd);
      if (territory) {
        setRelatedTerritories([...relatedTerritories, territory]);
      }
      setShowAddTerritoryModal(false);
      setSelectedTerritoryToAdd('');
      return true;
    }
    return false;
  };

  const handleAddTriumph = () => {
    if (selectedTriumphToAdd) {
      const triumph = triumphs.find(t => t.id === selectedTriumphToAdd);
      if (triumph) {
        setRelatedTriumphs([...relatedTriumphs, triumph]);
      }
      setShowAddTriumphModal(false);
      setSelectedTriumphToAdd('');
      return true;
    }
    return false;
  };

  const handleAddTradingPost = () => {
    if (selectedTradingPostToAdd) {
      setRelatedTradingPostIds([...relatedTradingPostIds, selectedTradingPostToAdd]);
      setShowAddTradingPostModal(false);
      setSelectedTradingPostToAdd('');
      return true;
    }
    return false;
  };

  // Determine which form is active and what buttons to show.
  // Portraits keep their own state in AdminPortraitForm.
  type ActiveFormState =
    | { kind: 'portraits' }
    | {
        kind: 'entity';
        noun: string;
        isCreateMode: boolean;
        selectedId: string;
        canSubmit: unknown;
        handleSubmit: (operation: OperationType) => unknown;
      };

  const getActiveFormState = (): ActiveFormState => {
    switch (selectedCategory) {
      case 'portraits':
        return { kind: 'portraits' };
      case 'campaign-types':
        return {
          kind: 'entity',
          noun: 'Campaign Type',
          isCreateMode: isCreateModeCampaignType,
          selectedId: selectedCampaignTypeId,
          canSubmit: campaignTypeName.trim(),
          handleSubmit: handleSubmitCampaignType
        };
      case 'territories':
        return {
          kind: 'entity',
          noun: 'Territory',
          isCreateMode: isCreateModeTerritory,
          selectedId: selectedTerritoryId,
          canSubmit: territoryName.trim(),
          handleSubmit: handleSubmitTerritory
        };
      case 'triumphs':
        return {
          kind: 'entity',
          noun: 'Triumph',
          isCreateMode: isCreateModeTriumph,
          selectedId: selectedTriumphId,
          canSubmit: triumphName.trim() && triumphCriteria.trim() && triumphCampaignTypeId,
          handleSubmit: handleSubmitTriumph
        };
    }
  };

  const activeForm = getActiveFormState();
  const territorySelectOptions = filteredTerritories.map((territory) => {
    const playingCardValue = territory.playing_card?.trim();
    const hasPlayingCardValue = Boolean(playingCardValue);
    const campaignTypeName = campaignTypes.find(
      (type) => type.id === territory.campaign_type_id
    )?.campaign_type_name;
    const hasCampaignTypeName = Boolean(campaignTypeName);
    const territoryMeta = hasCampaignTypeName ? campaignTypeName : '';

    return {
      value: territory.id,
      label: (
        <span className="inline-flex items-baseline gap-1">
          <span className="text-gray-400 inline-block w-8 text-center mr-1">
            {hasPlayingCardValue ? playingCardValue : '\u00A0'}
          </span>
          <span>{territory.territory_name}</span>
          {hasCampaignTypeName && (
            <span className="text-xs text-muted-foreground">
              {`• ${campaignTypeName}`}
            </span>
          )}
        </span>
      ),
      displayValue: [
        hasPlayingCardValue ? playingCardValue : null,
        territory.territory_name,
        territoryMeta || null
      ].filter(Boolean).join(' ')
    };
  });
  const campaignTypeSelectOptions = filteredCampaignTypes.map((type) => ({
    value: type.id,
    label: type.campaign_type_name
  }));

  return (
    <div
      className="fixed inset-0 bg-black/50 dark:bg-neutral-700/50 flex justify-center items-center z-50 px-[10px]"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="bg-card rounded-lg shadow-xl w-full max-w-4xl min-h-0 max-h-svh overflow-y-auto flex flex-col">
        <div className="border-b px-[10px] py-2 flex justify-between items-center">
          <div>
            <h3 className="text-xl md:text-2xl font-bold text-foreground">Campaign Management</h3>
            <p className="text-sm text-muted-foreground">Manage campaign types, portraits, territories, and triumphs</p>
          </div>
          <button
            onClick={onClose}
            className="text-muted-foreground hover:text-muted-foreground text-xl"
          >
            ×
          </button>
        </div>

        <div className="px-[10px] py-4">
          <div className="space-y-4">
            <EditionSelect
              value={editionId}
              onChange={handleEditionChange}
              defaultToCurrent
            />

            {/* Category Selector */}
            <div>
              <label className="block text-sm font-medium text-muted-foreground mb-1">
                Category *
              </label>
              <select
                value={selectedCategory}
                onChange={(e) => handleCategoryChange(e.target.value as CategoryType)}
                className="w-full p-2 border rounded-md"
                disabled={isLoading || portraitState.isBusy}
              >
                <option value="campaign-types">Campaign Types</option>
                <option value="portraits">Campaign Portraits</option>
                <option value="territories">Territories</option>
                <option value="triumphs">Campaign Triumphs</option>
              </select>
            </div>

            {selectedCategory === 'portraits' && (
              <AdminPortraitForm
                key={editionId}
                ref={portraitFormRef}
                catalogue="campaign"
                campaignTypes={filteredCampaignTypes}
                onStateChange={handlePortraitState}
                groupLabelPlaceholder="E.g. Law and Misrule"
                deleteWarning="Delete this portrait? Campaigns using it will fall back to their campaign type image."
              />
            )}

            {/* Campaign Types Section */}
            {selectedCategory === 'campaign-types' && (
              <>
                <div>
                  <div className="flex justify-between items-center mb-1">
                    <label className="block text-sm font-medium text-muted-foreground">
                      Select Campaign Type
                    </label>
                    <Button
                      onClick={handleCreateNewCampaignType}
                      disabled={isLoading}
                      className="text-xs h-7 px-3"
                    >
                      Create New
                    </Button>
                  </div>
                  <select
                    value={selectedCampaignTypeId}
                    onChange={(e) => handleCampaignTypeSelect(e.target.value)}
                    className="w-full p-2 border rounded-md"
                    disabled={isLoading}
                  >
                    <option value="">Select a campaign type to edit</option>
                    {filteredCampaignTypes.map((type) => (
                      <option key={type.id} value={type.id}>
                        {type.campaign_type_name}
                      </option>
                    ))}
                  </select>
                  {isCreateModeCampaignType && (
                    <p className="text-xs text-amber-600 mt-1">
                      Creating new campaign type. Select from dropdown to cancel and edit existing.
                    </p>
                  )}
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Campaign Type Name *
                  </label>
                  <Input
                    type="text"
                    value={campaignTypeName}
                    onChange={(e) => setCampaignTypeName(e.target.value)}
                    placeholder="e.g. Dominion Campaign"
                    className="w-full"
                    disabled={!isCreateModeCampaignType && !selectedCampaignTypeId}
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Image URL
                  </label>
                  <Input
                    type="text"
                    value={imageUrl}
                    onChange={(e) => setImageUrl(e.target.value)}
                    placeholder="https://example.com/image.jpg"
                    className="w-full"
                    disabled={!isCreateModeCampaignType && !selectedCampaignTypeId}
                  />
                </div>

                {/* Related Territories Section - Only show when editing */}
                {selectedCampaignTypeId && !isCreateModeCampaignType && (
                  <div>
                    <label className="block text-sm font-medium text-muted-foreground mb-1">
                      Related Territories
                    </label>
                    <Button
                      onClick={() => setShowAddTerritoryModal(true)}
                      variant="outline"
                      size="sm"
                      className="mb-2"
                    >
                      Add Territory
                    </Button>
                    {relatedTerritories.length > 0 && (
                      <div className="flex flex-wrap gap-2">
                        {relatedTerritories.map((territory) => (
                          <div
                            key={territory.id}
                            className="flex items-center gap-1 px-2 py-1 rounded-full text-sm bg-muted"
                          >
                            <span>{territory.territory_name}</span>
                            <button
                              onClick={() => {
                                setRelatedTerritories(relatedTerritories.filter(t => t.id !== territory.id));
                              }}
                              className="hover:text-red-500 focus:outline-hidden"
                            >
                              <HiX className="h-4 w-4" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Related Triumphs Section - Only show when editing */}
                {selectedCampaignTypeId && !isCreateModeCampaignType && (
                  <div>
                    <label className="block text-sm font-medium text-muted-foreground mb-1">
                      Related Triumphs
                    </label>
                    <Button
                      onClick={() => setShowAddTriumphModal(true)}
                      variant="outline"
                      size="sm"
                      className="mb-2"
                    >
                      Add Triumph
                    </Button>
                    {relatedTriumphs.length > 0 && (
                      <div className="flex flex-wrap gap-2">
                        {relatedTriumphs.map((triumph) => (
                          <div
                            key={triumph.id}
                            className="flex items-center gap-1 px-2 py-1 rounded-full text-sm bg-muted"
                          >
                            <span>{triumph.triumph}</span>
                            <button
                              onClick={() => {
                                setRelatedTriumphs(relatedTriumphs.filter(t => t.id !== triumph.id));
                              }}
                              className="hover:text-red-500 focus:outline-hidden"
                            >
                              <HiX className="h-4 w-4" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Resources and Phases Sections */}
                {(isCreateModeCampaignType || (selectedCampaignTypeId && !isCreateModeCampaignType)) && (
                  <>
                    <NameListInput
                      key={`resources-${selectedCampaignTypeId}`}
                      label="Resources"
                      placeholder="e.g. Meat"
                      names={campaignTypeResources}
                      onChange={setCampaignTypeResources}
                    />
                    <NameListInput
                      key={`phases-${selectedCampaignTypeId}`}
                      label="Phases"
                      placeholder="e.g. Occupation"
                      names={campaignTypePhases}
                      onChange={setCampaignTypePhases}
                    />
                    {campaignTypePhases.length > 0 && (
                      <div>
                        <label className="block text-sm font-medium text-muted-foreground mb-1">
                          Side Job Rewards
                        </label>
                        <p className="text-xs text-muted-foreground mb-2">
                          What a completed Side Job pays in each phase, such as D3x10. Leave blank for none.
                        </p>
                        <div className="overflow-x-auto">
                          <table className="text-sm">
                            <thead>
                              <tr>
                                <th className="pr-2 pb-1 text-left font-medium">Phase</th>
                                {[null, ...campaignTypeResources].map((resourceName) => (
                                  <th key={resourceName ?? ''} className="px-1 pb-1 text-left font-medium">
                                    {resourceName ?? 'Credits'}
                                  </th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {campaignTypePhases.map((phase) => (
                                <tr key={phase}>
                                  <td className="pr-2 py-1 whitespace-nowrap">{phase}</td>
                                  {[null, ...campaignTypeResources].map((resourceName) => (
                                    <td key={resourceName ?? ''} className="px-1 py-1">
                                      <Input
                                        type="text"
                                        value={campaignTypeSideJobRewards.find((reward) => reward.phase === phase && reward.resource_name === resourceName)?.amount ?? ''}
                                        onChange={(e) => setCampaignTypeSideJobRewards((cur) => [
                                          ...cur.filter((reward) => !(reward.phase === phase && reward.resource_name === resourceName)),
                                          { phase, resource_name: resourceName, amount: e.target.value },
                                        ])}
                                        placeholder="-"
                                        className="w-24"
                                      />
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}
                  </>
                )}

                {/* Default Trading Posts Section */}
                {(isCreateModeCampaignType || (selectedCampaignTypeId && !isCreateModeCampaignType)) && (
                  <div>
                    <label className="block text-sm font-medium text-muted-foreground mb-1">
                      Default Trading Posts
                    </label>
                    <Button
                      onClick={() => setShowAddTradingPostModal(true)}
                      variant="outline"
                      size="sm"
                      className="mb-2"
                      disabled={tradingPostTypes.filter(tp => !relatedTradingPostIds.includes(tp.id)).length === 0}
                    >
                      Add Trading Post
                    </Button>
                    {relatedTradingPostIds.length > 0 && (
                      <div className="flex flex-wrap gap-2">
                        {relatedTradingPostIds.map((id) => {
                          const tradingPost = tradingPostTypes.find(tp => tp.id === id);
                          return (
                            <div
                              key={id}
                              className="flex items-center gap-1 px-2 py-1 rounded-full text-sm bg-muted"
                            >
                              <span>{tradingPost?.trading_post_name ?? id}</span>
                              <button
                                onClick={() => setRelatedTradingPostIds(relatedTradingPostIds.filter(tid => tid !== id))}
                                className="hover:text-red-500 focus:outline-hidden"
                              >
                                <HiX className="h-4 w-4" />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            {/* Territories Section */}
            {selectedCategory === 'territories' && (
              <>
                <div>
                  <div className="flex justify-between items-center mb-1">
                    <label className="block text-sm font-medium text-muted-foreground">
                      Select Territory
                    </label>
                    <Button
                      onClick={handleCreateNewTerritory}
                      disabled={isLoading}
                      className="text-xs h-7 px-3"
                    >
                      Create New
                    </Button>
                  </div>
                  <Combobox
                    value={selectedTerritoryId}
                    onValueChange={handleTerritorySelect}
                    options={territorySelectOptions}
                    placeholder="Select a territory to edit"
                    clearable
                    disabled={isLoading}
                  />
                  {isCreateModeTerritory && (
                    <p className="text-xs text-amber-600 mt-1">
                      Creating new territory. Select from dropdown to cancel and edit existing.
                    </p>
                  )}
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Territory Name *
                  </label>
                  <Input
                    type="text"
                    value={territoryName}
                    onChange={(e) => setTerritoryName(e.target.value)}
                    placeholder="e.g. Settlement"
                    className="w-full"
                    disabled={!isCreateModeTerritory && !selectedTerritoryId}
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Campaign Type
                  </label>
                  <Combobox
                    value={territoryCampaignTypeId}
                    onValueChange={setTerritoryCampaignTypeId}
                    options={[
                      { value: '', label: 'None (unassigned)' },
                      ...campaignTypeSelectOptions
                    ]}
                    placeholder="None (unassigned)"
                    disabled={!isCreateModeTerritory && !selectedTerritoryId}
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Playing Card
                  </label>
                  <Combobox
                    value={territoryCardValue || NONE_CARD_VALUE}
                    onValueChange={(value) => setTerritoryCardValue(value === NONE_CARD_VALUE ? '' : value)}
                    options={territoryCardOptions}
                    placeholder="Select or enter a card value"
                    allowCustom
                    clearable
                    disabled={!isCreateModeTerritory && !selectedTerritoryId}
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Credits
                  </label>
                  <Input
                    type="number"
                    value={territoryCredits}
                    onChange={(e) => setTerritoryCredits(e.target.value)}
                    placeholder="e.g. 20"
                    className="w-full"
                    disabled={!isCreateModeTerritory && !selectedTerritoryId}
                  />
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-muted-foreground mb-1">
                      Controlled by
                    </label>
                    <Combobox
                      value={territoryControlledGangTypeId}
                      onValueChange={setTerritoryControlledGangTypeId}
                      options={gangTypes
                        .filter(gangType => !hasParentGangType(gangType))
                        .filter(gangType => !editionId || gangType.edition_id === editionId)
                        .map(gangType => ({ value: gangType.id, label: gangType.gang_type }))}
                      placeholder="Select a gang type"
                      clearable
                      disabled={!isCreateModeTerritory && !selectedTerritoryId}
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-muted-foreground mb-1">
                      Controlled credits
                    </label>
                    <Input
                      type="number"
                      value={territoryControlledCredits}
                      onChange={(e) => setTerritoryControlledCredits(e.target.value)}
                      placeholder="e.g. 30"
                      className="w-full"
                      disabled={!isCreateModeTerritory && !selectedTerritoryId}
                    />
                  </div>
                </div>

              </>
            )}

            {/* Triumphs Section */}
            {selectedCategory === 'triumphs' && (
              <>
                <div>
                  <div className="flex justify-between items-center mb-1">
                    <label className="block text-sm font-medium text-muted-foreground">
                      Select Triumph
                    </label>
                    <Button
                      onClick={handleCreateNewTriumph}
                      disabled={isLoading}
                      className="text-xs h-7 px-3"
                    >
                      Create New
                    </Button>
                  </div>
                  <select
                    value={selectedTriumphId}
                    onChange={(e) => handleTriumphSelect(e.target.value)}
                    className="w-full p-2 border rounded-md"
                    disabled={isLoading}
                  >
                    <option value="">Select a triumph to edit</option>
                    {filteredTriumphs.map((triumph) => (
                      <option key={triumph.id} value={triumph.id}>
                        {triumph.triumph}
                      </option>
                    ))}
                  </select>
                  {isCreateModeTriumph && (
                    <p className="text-xs text-amber-600 mt-1">
                      Creating new triumph. Select from dropdown to cancel and edit existing.
                    </p>
                  )}
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Triumph Name *
                  </label>
                  <Input
                    type="text"
                    value={triumphName}
                    onChange={(e) => setTriumphName(e.target.value)}
                    placeholder="e.g. First Blood"
                    className="w-full"
                    disabled={!isCreateModeTriumph && !selectedTriumphId}
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Criteria *
                  </label>
                  <Textarea
                    value={triumphCriteria}
                    onChange={(e) => setTriumphCriteria(e.target.value)}
                    placeholder="Enter the criteria for this triumph"
                    className="w-full min-h-[100px]"
                    disabled={!isCreateModeTriumph && !selectedTriumphId}
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    Campaign Type *
                  </label>
                  <select
                    value={triumphCampaignTypeId}
                    onChange={(e) => setTriumphCampaignTypeId(e.target.value)}
                    className="w-full p-2 border rounded-md"
                    disabled={!isCreateModeTriumph && !selectedTriumphId}
                  >
                    <option value="">Select a campaign type</option>
                    {filteredCampaignTypes.map((type) => (
                      <option key={type.id} value={type.id}>
                        {type.campaign_type_name}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            )}
          </div>
        </div>

        <div className="border-t px-[10px] py-2 flex flex-wrap justify-end gap-2">
          <Button
            variant="outline"
            onClick={onClose}
            disabled={selectedCategory === 'portraits' ? portraitState.isBusy : isLoading}
            className="flex-1"
          >
            Cancel
          </Button>

          {activeForm.kind === 'portraits' ? (
            <>
              {portraitState.isCreateMode && (
                <Button
                  onClick={() => portraitFormRef.current?.save()}
                  disabled={!portraitState.canSave}
                  className="flex-1 bg-neutral-900 text-white rounded-sm hover:bg-gray-800"
                >
                  {portraitState.pendingAction === 'save' ? 'Creating...' : 'Create Portrait'}
                </Button>
              )}

              {portraitState.hasSelection && (
                <>
                  <Button
                    onClick={() => portraitFormRef.current?.save()}
                    disabled={!portraitState.canSave}
                    className="flex-1 bg-neutral-900 text-white rounded-sm hover:bg-gray-800"
                  >
                    {portraitState.pendingAction === 'save' ? 'Updating...' : 'Update Portrait'}
                  </Button>
                  <Button
                    onClick={() => portraitFormRef.current?.remove()}
                    disabled={!portraitState.canDelete}
                    className="flex-1 bg-red-600 text-white rounded-sm hover:bg-red-700"
                  >
                    {portraitState.pendingAction === 'delete' ? 'Deleting...' : 'Delete Portrait'}
                  </Button>
                </>
              )}
            </>
          ) : (
            <>
              {activeForm.isCreateMode && (
                <Button
                  onClick={() => activeForm.handleSubmit(OperationType.POST)}
                  disabled={!activeForm.canSubmit || isLoading}
                  className="flex-1 bg-neutral-900 text-white rounded-sm hover:bg-gray-800"
                >
                  {isLoading ? 'Creating...' : `Create ${activeForm.noun}`}
                </Button>
              )}

              {!activeForm.isCreateMode && activeForm.selectedId && (
                <Button
                  onClick={() => activeForm.handleSubmit(OperationType.UPDATE)}
                  disabled={!activeForm.canSubmit || isLoading}
                  className="flex-1 bg-neutral-900 text-white rounded-sm hover:bg-gray-800"
                >
                  {isLoading ? 'Updating...' : `Update ${activeForm.noun}`}
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Add Territory Modal */}
      {showAddTerritoryModal && (
        <Modal
          title="Add Territory"
          content={
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Select a territory to relate to this campaign type
              </p>
              <select
                value={selectedTerritoryToAdd}
                onChange={(e) => setSelectedTerritoryToAdd(e.target.value)}
                className="w-full p-2 border rounded-md"
              >
                <option value="">Select a territory</option>
                {availableTerritories.map((territory) => (
                  <option key={territory.id} value={territory.id}>
                    {territory.territory_name}
                  </option>
                ))}
              </select>
            </div>
          }
          onClose={() => {
            setShowAddTerritoryModal(false);
            setSelectedTerritoryToAdd('');
          }}
          onConfirm={handleAddTerritory}
          confirmText="Add Territory"
          confirmDisabled={!selectedTerritoryToAdd}
        />
      )}

      {/* Add Triumph Modal */}
      {showAddTriumphModal && (
        <Modal
          title="Add Triumph"
          content={
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Select a triumph to relate to this campaign type
              </p>
              <select
                value={selectedTriumphToAdd}
                onChange={(e) => setSelectedTriumphToAdd(e.target.value)}
                className="w-full p-2 border rounded-md"
              >
                <option value="">Select a triumph</option>
                {availableTriumphs.map((triumph) => (
                  <option key={triumph.id} value={triumph.id}>
                    {triumph.triumph}
                  </option>
                ))}
              </select>
            </div>
          }
          onClose={() => {
            setShowAddTriumphModal(false);
            setSelectedTriumphToAdd('');
          }}
          onConfirm={handleAddTriumph}
          confirmText="Add Triumph"
          confirmDisabled={!selectedTriumphToAdd}
        />
      )}

      {/* Add Trading Post Modal */}
      {showAddTradingPostModal && (
        <Modal
          title="Add Trading Post"
          content={
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Select a trading post to add as a default for this campaign type
              </p>
              <select
                value={selectedTradingPostToAdd}
                onChange={(e) => setSelectedTradingPostToAdd(e.target.value)}
                className="w-full p-2 border rounded-md"
              >
                <option value="">Select a trading post</option>
                {tradingPostTypes
                  .filter(tp => !relatedTradingPostIds.includes(tp.id))
                  .map((tp) => (
                    <option key={tp.id} value={tp.id}>
                      {tp.trading_post_name}
                    </option>
                  ))}
              </select>
            </div>
          }
          onClose={() => {
            setShowAddTradingPostModal(false);
            setSelectedTradingPostToAdd('');
          }}
          onConfirm={handleAddTradingPost}
          confirmText="Add Trading Post"
          confirmDisabled={!selectedTradingPostToAdd}
        />
      )}
    </div>
  );
}
