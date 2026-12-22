import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import Modal from '@/components/ui/modal';
import { RemovableChip } from "@/components/admin/removable-chip";

export interface FighterTypeEquipmentDiscount {
  equipment_id: string;
  adjusted_cost: number;
}

interface EquipmentOption {
  id: string;
  equipment_name: string;
}

/**
 * The Equipment Adjusted Costs section of the admin fighter type editor: what an item costs
 * this fighter type. Every edition's items label a saved cost; the dialog offers only the
 * edition's own.
 */
export function FighterTypeAdjustedCostsEditor({
  discounts, onChange, equipment, selectEquipment, disabled,
}: {
  discounts: FighterTypeEquipmentDiscount[];
  onChange: (discounts: FighterTypeEquipmentDiscount[]) => void;
  equipment: EquipmentOption[];
  selectEquipment: EquipmentOption[];
  // No gang type picked yet
  disabled: boolean;
}) {
  const [showDialog, setShowDialog] = useState(false);
  const [equipmentId, setEquipmentId] = useState('');
  const [cost, setCost] = useState('');

  const closeDialog = () => {
    setShowDialog(false);
    setEquipmentId('');
    setCost('');
  };

  // Modal closes the dialog itself unless this returns false.
  const handleAdd = () => {
    if (!equipmentId || !cost) {
      toast.error('Please select equipment and enter an adjusted cost');
      return false;
    }

    const adjustedCost = parseInt(cost);
    if (isNaN(adjustedCost) || adjustedCost < 0) {
      toast.error('Please enter a valid cost (must be 0 or greater)');
      return false;
    }

    onChange([...discounts, { equipment_id: equipmentId, adjusted_cost: adjustedCost }]);
  };

  return (
    <div>
      <label className="block text-sm font-medium text-muted-foreground mb-1">
        Equipment Adjusted Costs
      </label>
      <Button
        onClick={() => setShowDialog(true)}
        variant="outline"
        size="sm"
        className="mb-2"
        disabled={disabled}
      >
        Add Equipment Adjusted Cost
      </Button>
      {disabled && (
        <p className="text-sm text-muted-foreground mb-2">
          Select a gang type to add equipment adjusted costs
        </p>
      )}

      {discounts.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {discounts.map((adjusted_cost) => {
            const item = equipment.find(e => e.id === adjusted_cost.equipment_id);
            if (!item) return null;

            return (
              <RemovableChip
                key={adjusted_cost.equipment_id}
                label={`${item.equipment_name} (${adjusted_cost.adjusted_cost} credits)`}
                onRemove={() => onChange(discounts.filter(d => d.equipment_id !== adjusted_cost.equipment_id))}
              />
            );
          })}
        </div>
      )}

      {showDialog && (
        <Modal
          title="Equipment Adjusted Cost Menu"
          helper="Select equipment and enter an adjusted cost"
          width="sm"
          onClose={closeDialog}
          onConfirm={handleAdd}
          confirmText="Save Adjusted Cost"
          confirmDisabled={!equipmentId || !cost || parseInt(cost) < 0}
        >
          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium mb-1">Equipment</label>
              <select
                value={equipmentId}
                onChange={(e) => setEquipmentId(e.target.value)}
                className="w-full p-2 border rounded-md"
              >
                <option value="">Select equipment</option>
                {selectEquipment
                  .filter(item => !discounts.some(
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
