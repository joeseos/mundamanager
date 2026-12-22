import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import Modal from '@/components/ui/modal';
import { RemovableChip } from "@/components/admin/removable-chip";

export interface FighterTypeGangCost {
  gang_type_id: string;
  adjusted_cost: number;
  gang_affiliation_id?: string | null;
}

interface GangTypeOption {
  id: string;
  gang_type: string;
}

interface AffiliationOption {
  id: string;
  name: string;
}

/**
 * The Gang-Specific Costs section of the admin fighter type editor: a fighter
 * type's cost per gang type, optionally per affiliation. Every edition's names
 * label a saved cost; the dialog offers only the edition's own.
 */
export function FighterTypeGangCostsEditor({
  costs, onChange, gangTypes, selectGangTypes, affiliations, selectAffiliations,
}: {
  costs: FighterTypeGangCost[];
  onChange: (costs: FighterTypeGangCost[]) => void;
  gangTypes: GangTypeOption[];
  selectGangTypes: GangTypeOption[];
  affiliations: AffiliationOption[];
  selectAffiliations: AffiliationOption[];
}) {
  const [showDialog, setShowDialog] = useState(false);
  const [gangTypeId, setGangTypeId] = useState('');
  const [affiliationId, setAffiliationId] = useState('');
  const [cost, setCost] = useState('');

  const closeDialog = () => {
    setShowDialog(false);
    setGangTypeId('');
    setAffiliationId('');
    setCost('');
  };

  // Modal closes the dialog itself unless this returns false.
  const handleAdd = () => {
    const adjustedCost = parseInt(cost);
    if (!gangTypeId || isNaN(adjustedCost) || adjustedCost < 0) {
      toast.error('Please select a gang type and enter a cost of 0 or more');
      return false;
    }

    const newCost: FighterTypeGangCost = {
      gang_type_id: gangTypeId,
      adjusted_cost: adjustedCost,
      gang_affiliation_id: affiliationId || null
    };

    // One cost per gang type and affiliation: a repeat replaces the earlier one
    onChange([
      ...costs.filter(item => !(
        item.gang_type_id === newCost.gang_type_id &&
        (item.gang_affiliation_id ?? null) === newCost.gang_affiliation_id
      )),
      newCost,
    ]);
  };

  return (
    <div>
      <label className="block text-sm font-medium text-muted-foreground mb-1">
        Gang-Specific Costs
      </label>
      <Button
        onClick={() => setShowDialog(true)}
        variant="outline"
        size="sm"
        className="mb-2"
      >
        Add Gang-Specific Cost
      </Button>

      {costs.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {costs.map((gangCost, index) => {
            const gangType = gangTypes.find(g => g.id === gangCost.gang_type_id);
            const affiliation = gangCost.gang_affiliation_id
              ? affiliations.find(a => a.id === gangCost.gang_affiliation_id)
              : null;
            const gangLabel = gangType?.gang_type || 'Unknown Gang';

            return (
              <RemovableChip
                key={`${gangCost.gang_type_id}-${gangCost.gang_affiliation_id || 'none'}`}
                label={`${affiliation ? `${gangLabel} (${affiliation.name})` : gangLabel} - ${gangCost.adjusted_cost} credits`}
                onRemove={() => onChange(costs.filter((_, i) => i !== index))}
              />
            );
          })}
        </div>
      )}

      {showDialog && (
        <Modal
          title="Gang-Specific Cost"
          helper="Select a gang type, optionally select an affiliation, and enter an adjusted cost for this fighter"
          onClose={closeDialog}
          onConfirm={handleAdd}
          confirmText="Save Cost"
          confirmDisabled={!gangTypeId || !cost}
        >
          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium mb-1">Gang Type *</label>
              <select
                value={gangTypeId}
                onChange={(e) => setGangTypeId(e.target.value)}
                className="w-full p-2 border rounded-md"
              >
                <option value="">Select a gang type</option>
                {selectGangTypes.map((gangType) => (
                  <option key={gangType.id} value={gangType.id}>
                    {gangType.gang_type}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-sm font-medium mb-1">Gang Affiliation (Optional)</label>
              <select
                value={affiliationId}
                onChange={(e) => setAffiliationId(e.target.value)}
                className="w-full p-2 border rounded-md"
              >
                <option value="">None (applies to all gangs of this type)</option>
                {selectAffiliations.map((affiliation) => (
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
                value={cost}
                onChange={(e) => setCost(e.target.value)}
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
  );
}
