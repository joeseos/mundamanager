"use client";

import React, { useState, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import Modal from '@/components/ui/modal';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { Combobox } from '@/components/ui/combobox';
import { copyFighter } from '@/app/actions/copy-fighter';
import { toast } from 'sonner';
import { InfoTooltip } from '@/components/ui/info-tooltip';
import type { Gang } from '@/app/lib/get-user-gangs';

type OwnerGang = Pick<Gang, 'id' | 'name' | 'credits' | 'gang_type' | 'edition_slug'>;

const gangLabel = (name?: string | null, gangType?: string | null) =>
  [name, gangType].filter(Boolean).join(' \u2022 ');

interface VehicleInfo {
  id: string;
  vehicle_name: string;
  cost: number;
}

interface CopyFighterModalProps {
  fighterId: string;
  currentName: string;
  currentGangId: string;
  currentGangName?: string;
  currentGangType?: string | null;
  /** Owner of the fighter's gang: the copy can go to any of their gangs of the same edition */
  gangOwnerId?: string;
  onClose: () => void;
  onSuccess?: () => void;
  fighterBaseCost: number;
  fighterFullCost: number;
  vehicles?: VehicleInfo[];
  vehicleEquipmentCost?: number;
  gangCredits?: number;
}

export default function CopyFighterModal({
  fighterId,
  currentName,
  currentGangId,
  currentGangName,
  currentGangType,
  gangOwnerId,
  onClose,
  onSuccess,
  fighterBaseCost,
  fighterFullCost,
  vehicles,
  vehicleEquipmentCost,
  gangCredits,
}: CopyFighterModalProps) {
  const [name, setName] = useState(currentName);
  const [submitting, setSubmitting] = useState(false);
  const [deductCredits, setDeductCredits] = useState(true);
  const [copyAsExperienced, setCopyAsExperienced] = useState(false);
  const [copyVehicles, setCopyVehicles] = useState(true);
  const [targetGangId, setTargetGangId] = useState(currentGangId);
  const router = useRouter();

  const { data: ownerGangs, isLoading: loadingGangs } = useQuery({
    queryKey: ['user-gangs', gangOwnerId],
    queryFn: async () => {
      const response = await fetch(`/api/users/${gangOwnerId}/gangs`);
      if (!response.ok) throw new Error('Failed to fetch user gangs');
      return response.json() as Promise<OwnerGang[]>;
    },
    enabled: !!gangOwnerId,
    meta: { errorMessage: 'Failed to load gangs' },
    // Credits shown for the other gangs; refetch on every modal open
    staleTime: 0,
  });

  // Fighter types and equipment are per edition, so only the current gang's edition qualifies
  const targetGangs = useMemo(() => {
    const editionSlug = ownerGangs?.find(g => g.id === currentGangId)?.edition_slug;
    return (ownerGangs ?? [])
      .filter(g => g.edition_slug === editionSlug)
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));
  }, [ownerGangs, currentGangId]);
  const targetGang = targetGangs.find(g => g.id === targetGangId);
  const targetCredits = targetGangId === currentGangId ? gangCredits : targetGang?.credits;

  // Computed values for vehicles
  const hasVehicles = vehicles && vehicles.length > 0;
  const totalVehicleCost = useMemo(() => {
    if (!vehicles) return 0;
    return vehicles.reduce((sum, v) => sum + (v.cost || 0), 0) + (vehicleEquipmentCost || 0);
  }, [vehicles, vehicleEquipmentCost]);

  const calculatedCost = useMemo(() => {
    let fighterCost = copyAsExperienced ? fighterFullCost : fighterBaseCost;

    // If copying experienced fighter with vehicles, fighterFullCost includes vehicle costs
    // Subtract them so we can add back separately based on copyVehicles checkbox
    if (copyAsExperienced && hasVehicles) {
      fighterCost = fighterCost - totalVehicleCost;
    }

    const vehicleCost = (hasVehicles && copyVehicles) ? totalVehicleCost : 0;
    return fighterCost + vehicleCost;
  }, [copyAsExperienced, fighterBaseCost, fighterFullCost, copyVehicles, hasVehicles, totalVehicleCost]);

  const handleConfirm = async () => {
    if (!name.trim()) return false;

    setSubmitting(true);
    const result = await copyFighter({
      fighter_id: fighterId,
      target_gang_id: targetGangId,
      new_name: name.trim(),
      add_to_rating: true,
      deduct_credits: deductCredits,
      copy_as_experienced: copyAsExperienced,
      calculated_cost: calculatedCost,
      copy_vehicles: copyVehicles,
    });
    setSubmitting(false);

    if (!result.success) {
      toast.error('Copy failed', { description: result.error || 'Unknown error' });
      return false;
    }

    const copiedTo = targetGangId === currentGangId ? '' : ` to ${targetGang?.name ?? 'the selected gang'}`;
    toast.success('Fighter copied', {
      description: result.data?.copied_vehicles
        ? `${result.data?.fighter_name} was successfully copied${copiedTo} with ${result.data.copied_vehicles} vehicle(s).`
        : `${result.data?.fighter_name} was successfully copied${copiedTo}.`,
      ...(copiedTo && {
        action: { label: 'View', onClick: () => router.push(`/fighter/${result.data!.fighter_id}`) }
      })
    });

    onClose();
    onSuccess?.();

    return true;
  };

  return (
    <Modal
      title="Copy Fighter"
      headerContent={
        targetCredits != null && (
          <div className="flex items-center gap-2">
            <span className="text-sm text-muted-foreground">Gang Credits</span>
            <span className="bg-green-500 text-white px-3 py-1 rounded-full text-sm">
              {targetCredits}
            </span>
          </div>
        )
      }
      helper="Choose a name for the fighter copy."
      onClose={onClose}
      onConfirm={handleConfirm}
      confirmText={submitting ? 'Copying...' : 'Copy'}
      confirmDisabled={!name.trim() || submitting}
      width="md"
    >
      <div className="space-y-4">
        <div className="space-y-2">
          <label className="block text-sm font-medium text-muted-foreground">
            New fighter name
          </label>
          <Input
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder={currentName}
          />
        </div>

        <div className="space-y-2">
          <label htmlFor="copyTargetGang" className="block text-sm font-medium text-muted-foreground">
            Gang
          </label>
          <Combobox
            id="copyTargetGang"
            options={loadingGangs
              // Shown until the owner's gangs load, so the field never starts empty
              ? [{ value: currentGangId, label: gangLabel(currentGangName, currentGangType) }]
              : targetGangs.map(g => ({ value: g.id, label: gangLabel(g.name, g.gang_type) }))}
            value={targetGangId}
            onValueChange={value => setTargetGangId(value || currentGangId)}
            placeholder="Select gang"
            disabled={loadingGangs}
          />
        </div>

        <div className="space-y-3 pt-2 border-t">
          <div className="text-xs font-semibold text-muted-foreground mb-2">Copy Type</div>

          <div className="flex items-center space-x-2">
            <Checkbox
              id="copyAsExperienced"
              checked={copyAsExperienced}
              onCheckedChange={(checked) => setCopyAsExperienced(checked === true)}
            />
            <label htmlFor="copyAsExperienced" className="text-sm font-medium text-muted-foreground cursor-pointer">
              Copy as experienced fighter
            </label>
            <InfoTooltip ariaLabel="About copying as an experienced fighter">
              Includes XP, advancements, and lasting injuries
            </InfoTooltip>
          </div>

          <div className="text-xs text-muted-foreground ml-6">
            {copyAsExperienced
              ? `Full copy with all experience, stat advancements, and lasting injuries`
              : `Base fighter with equipment and default skills (fresh recruit)`
            }
          </div>

          <div className="border-t pt-3 mt-3">
            <div className="text-xs font-semibold text-muted-foreground mb-2">Credits & Rating</div>

            <div className="flex items-center space-x-2">
              <Checkbox
                id="deductCredits"
                checked={deductCredits}
                onCheckedChange={(checked) => setDeductCredits(checked === true)}
              />
              <label htmlFor="deductCredits" className="text-sm font-medium text-muted-foreground cursor-pointer">
                Deduct fighter cost from gang credits ({calculatedCost} credits)
              </label>
            </div>
          </div>

          {/* Vehicle Section - only show if fighter has vehicles */}
          {hasVehicles && (
            <div className="border-t pt-3 mt-3">
              <div className="text-xs font-semibold text-muted-foreground mb-2">Vehicle</div>

              <div className="flex items-center space-x-2 mb-2">
                <Checkbox
                  id="copyVehicles"
                  checked={copyVehicles}
                  onCheckedChange={(checked) => setCopyVehicles(checked === true)}
                />
                <label htmlFor="copyVehicles" className="text-sm font-medium text-muted-foreground cursor-pointer">
                  Copy assigned vehicle{vehicles!.length > 1 ? 's' : ''} ({vehicles!.map(v => v.vehicle_name).join(', ')} - {totalVehicleCost} credits)
                </label>
                <InfoTooltip ariaLabel="About copying assigned vehicles">
                  Includes vehicle base cost and all equipment
                </InfoTooltip>
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
