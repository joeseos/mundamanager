'use client';

import { ReactNode, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { HiX } from "react-icons/hi";
import { toast } from 'sonner';
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import Modal from "@/components/ui/modal";
import { EditionSelect } from '@/components/edition-select';
import { GangOriginOptions } from "@/components/admin/gang-scope-options";
import { VehicleTypeEquipment, VehicleTypeHardpoint } from '@/types/vehicle';

interface AdminVehicleTypeModalProps {
  mode: 'add' | 'edit';
  onClose: () => void;
}

const STATS = [
  { key: 'cost', label: 'Cost' },
  { key: 'movement', label: 'Movement' },
  { key: 'front', label: 'Front Armor' },
  { key: 'side', label: 'Side Armor' },
  { key: 'rear', label: 'Rear Armor' },
  { key: 'hull_points', label: 'Hull Points' },
  { key: 'handling', label: 'Handling' },
  { key: 'save', label: 'Save' },
  { key: 'body_slots', label: 'Body Slots' },
  { key: 'drive_slots', label: 'Drive Slots' },
  { key: 'engine_slots', label: 'Engine Slots' },
] as const;
type StatKey = typeof STATS[number]['key'];
const NO_STATS = Object.fromEntries(STATS.map(stat => [stat.key, ''])) as Record<StatKey, string>;

const ARCS = ['Front', 'Left', 'Right', 'Rear'];

// The Gang Type select's value for a vehicle any gang can take, saved as no gang type
const GENERIC = 'generic';

type EquipmentScope = 'gang_origin_id' | 'gang_type_id';

interface VehicleTypeOption {
  id: string;
  vehicle_type: string;
  edition_id: string;
}

/** GET /api/admin/vehicles?id= */
interface VehicleTypeDetails extends VehicleTypeOption, Record<StatKey, number | null> {
  gang_type_id: string | null;
  special_rules: string[] | null;
  hardpoints: VehicleTypeHardpoint[] | null;
  equipment: VehicleTypeEquipment[];
}

async function fetchJson(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to fetch ${url}`);
  return response.json();
}

function Chip({ onRemove, children }: { onRemove: () => void; children: ReactNode }) {
  return (
    <div className="flex items-center gap-1 px-2 py-1 rounded-full text-sm bg-muted">
      <span>{children}</span>
      <button type="button" onClick={onRemove} className="hover:text-red-500 focus:outline-hidden">
        <HiX className="h-4 w-4" />
      </button>
    </div>
  );
}

/**
 * Add and Edit Vehicle Type. Edit first picks an existing vehicle type and loads
 * it into the form; Add starts from a blank form. Both save every field.
 */
export function AdminVehicleTypeModal({ mode, onClose }: AdminVehicleTypeModalProps) {
  const isEdit = mode === 'edit';
  const queryClient = useQueryClient();

  const [editionId, setEditionId] = useState('');
  // The vehicle type being edited; empty when adding
  const [selectedVehicleTypeId, setSelectedVehicleTypeId] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  const [vehicleType, setVehicleType] = useState('');
  const [gangTypeId, setGangTypeId] = useState('');
  const [stats, setStats] = useState(NO_STATS);
  const [specialRules, setSpecialRules] = useState('');
  const [equipment, setEquipment] = useState<VehicleTypeEquipment[]>([]);
  const [hardpoints, setHardpoints] = useState<VehicleTypeHardpoint[]>([]);

  // The dialog adding equipment for one gang origin or gang type; null while closed
  const [scopeDraft, setScopeDraft] = useState<{
    scope: EquipmentScope;
    scopeId: string;
    equipmentIds: string[];
  } | null>(null);

  const { data: vehicleTypes = [] } = useQuery<VehicleTypeOption[]>({
    queryKey: ['admin-vehicle-types'],
    queryFn: () => fetchJson('/api/admin/vehicles'),
    enabled: isEdit,
  });

  const { data: details } = useQuery<VehicleTypeDetails>({
    queryKey: ['admin-vehicle-type-details', selectedVehicleTypeId],
    queryFn: () => fetchJson(`/api/admin/vehicles?id=${selectedVehicleTypeId}`),
    enabled: !!selectedVehicleTypeId,
    // Every pick loads the row again: the save replaces every field, so an old copy would undo newer changes
    gcTime: 0,
    // A refetch on reconnect would overwrite unsaved edits
    staleTime: Infinity,
    meta: { errorMessage: 'Failed to load vehicle type' },
  });

  // Fills the form each time details arrive. Every field is set, so nothing of the
  // previous vehicle type can be saved onto this one.
  const [loadedDetails, setLoadedDetails] = useState<VehicleTypeDetails>();
  if (details && details !== loadedDetails) {
    setLoadedDetails(details);
    setEditionId(details.edition_id);
    setVehicleType(details.vehicle_type);
    setGangTypeId(details.gang_type_id ?? GENERIC);
    setStats(Object.fromEntries(STATS.map(({ key }) => [key, details[key]?.toString() ?? ''])) as Record<StatKey, string>);
    setSpecialRules(details.special_rules?.join(', ') ?? '');
    setEquipment(details.equipment);
    setHardpoints(details.hardpoints ?? []);
  }

  const showForm = !isEdit || !!details;

  const { data: allEquipment = [] } = useQuery<Array<{ id: string; equipment_name: string; edition_id: string }>>({
    queryKey: ['admin-equipment-slim'],
    queryFn: () => fetchJson('/api/admin/equipment?slim=true'),
    meta: { errorMessage: 'Failed to load equipment' },
  });

  const { data: gangTypes = [] } = useQuery<Array<{ id: string; gang_type: string; edition_id: string }>>({
    queryKey: ['admin-gang-types'],
    queryFn: () => fetchJson('/api/admin/gang-types'),
  });

  const { data: gangOrigins = [] } = useQuery<Array<{ id: string; origin_name: string; edition_id: string }>>({
    queryKey: ['admin-gang-origins'],
    queryFn: () => fetchJson('/api/admin/gang-origins'),
  });

  // The dropdowns offer the chosen edition only
  const inEdition = <T extends { edition_id: string }>(list: T[]) => list.filter(item => item.edition_id === editionId);

  const gangTypeOptions = inEdition(gangTypes).map(gangType => (
    <option key={gangType.id} value={gangType.id}>{gangType.gang_type}</option>
  ));

  const equipmentName = (id: string) => allEquipment.find(item => item.id === id)?.equipment_name ?? '…';

  /** Equipment <option>s that the scope doesn't already have. */
  const equipmentOptions = (scope: Partial<VehicleTypeEquipment>, picked: string[] = []) => {
    const taken = new Set([
      ...picked,
      ...equipment
        .filter(row => row.gang_origin_id === (scope.gang_origin_id ?? null) && row.gang_type_id === (scope.gang_type_id ?? null))
        .map(row => row.equipment_id),
    ]);
    return inEdition(allEquipment)
      .filter(item => !taken.has(item.id))
      .map(item => <option key={item.id} value={item.id}>{item.equipment_name}</option>);
  };

  const scopes = {
    gang_origin_id: {
      title: 'Gang Origin Equipment',
      label: 'Gang Origin',
      options: <GangOriginOptions origins={inEdition(gangOrigins)} />,
      nameOf: (id: string | null) => gangOrigins.find(origin => origin.id === id)?.origin_name ?? '…',
    },
    gang_type_id: {
      title: 'Gang Type Equipment',
      label: 'Gang Type',
      options: gangTypeOptions,
      nameOf: (id: string | null) => gangTypes.find(gangType => gangType.id === id)?.gang_type ?? '…',
    },
  };

  const addEquipment = (equipmentIds: string[], scope: Partial<VehicleTypeEquipment> = {}) =>
    setEquipment(prev => [
      ...prev,
      ...equipmentIds.map(equipment_id => ({ gang_origin_id: null, gang_type_id: null, ...scope, equipment_id })),
    ]);

  const removeEquipment = (row: VehicleTypeEquipment) =>
    setEquipment(prev => prev.filter(other => other !== row));

  const updateHardpoint = (index: number, patch: Partial<VehicleTypeHardpoint>) =>
    setHardpoints(prev => prev.map((hardpoint, i) => i === index ? { ...hardpoint, ...patch } : hardpoint));

  const handleEditionChange = (newEditionId: string) => {
    setEditionId(newEditionId);
    if (isEdit) {
      setSelectedVehicleTypeId('');
    } else {
      // Picked from the edition being left
      setGangTypeId('');
      setEquipment([]);
    }
  };

  const missingRequired =
    !editionId ||
    !vehicleType.trim() ||
    !gangTypeId ||
    STATS.some(({ key }) => !stats[key]);

  // Resolves to whether Modal should close: after Add, but Edit stays open for more changes.
  const handleSubmit = async (): Promise<boolean> => {
    setIsSaving(true);
    try {
      const response = await fetch(
        isEdit ? `/api/admin/vehicles?id=${selectedVehicleTypeId}` : '/api/admin/vehicles',
        {
          method: isEdit ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            vehicle_type: vehicleType,
            gang_type_id: gangTypeId === GENERIC ? null : gangTypeId,
            edition_id: editionId,
            ...Object.fromEntries(STATS.map(({ key }) => [key, Number(stats[key])])),
            special_rules: specialRules.split(',').map(rule => rule.trim()).filter(Boolean),
            equipment,
            hardpoints,
          }),
        }
      );
      if (!response.ok) throw new Error('Failed to save vehicle type');

      toast.success(isEdit ? 'Vehicle type updated successfully' : 'Vehicle type created successfully');

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin-vehicle-types'] }),
        queryClient.invalidateQueries({ queryKey: ['admin-vehicle-type-details'] }),
      ]);
      return !isEdit;
    } catch (error) {
      console.error('Error saving vehicle type:', error);
      toast.error(isEdit ? 'Failed to update vehicle type' : 'Failed to create vehicle type');
      return false;
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <>
      <Modal
        title={isEdit ? 'Edit Vehicle Type' : 'Add Vehicle Type'}
        helper="Fields marked with * are required."
        width="4xl"
        onClose={onClose}
        onConfirm={handleSubmit}
        confirmText={isEdit
          ? (isSaving ? 'Updating...' : 'Update Vehicle Type')
          : (isSaving ? 'Adding...' : 'Add Vehicle Type')}
        confirmDisabled={!showForm || missingRequired}
      >
        {/* Every control inside is disabled while a save runs */}
        <fieldset disabled={isSaving} className="min-w-0 grid grid-cols-3 gap-4">
          <div className="col-span-3">
            <EditionSelect value={editionId} onChange={handleEditionChange} defaultToCurrent />
          </div>

          {isEdit && (
            <div className="col-span-3 mb-4 border-b pb-6">
              <label className="block text-sm font-medium text-muted-foreground mb-1">
                Select Vehicle Type to Edit *
              </label>
              <select
                value={selectedVehicleTypeId}
                onChange={(e) => setSelectedVehicleTypeId(e.target.value)}
                className="w-full p-2 border rounded-md"
              >
                <option value="">Select a vehicle type</option>
                {inEdition(vehicleTypes).map((vehicle) => (
                  <option key={vehicle.id} value={vehicle.id}>{vehicle.vehicle_type}</option>
                ))}
              </select>
            </div>
          )}

          {showForm && (
            <>
              <div className="col-span-3">
                <label className="block text-sm font-medium text-muted-foreground mb-1">
                  Vehicle Type Name *
                </label>
                <Input
                  type="text"
                  value={vehicleType}
                  onChange={(e) => setVehicleType(e.target.value)}
                  placeholder="e.g. Rockgrinder"
                />
              </div>

              <div className="col-span-3">
                <label className="block text-sm font-medium text-muted-foreground mb-1">
                  Gang Type *
                </label>
                <select
                  value={gangTypeId}
                  onChange={(e) => setGangTypeId(e.target.value)}
                  className="w-full p-2 border rounded-md"
                >
                  <option value="">Select a gang type</option>
                  <option value={GENERIC}>Generic</option>
                  {gangTypeOptions}
                </select>
              </div>

              {STATS.map(({ key, label }) => (
                <div key={key}>
                  <label className="block text-sm font-medium text-muted-foreground mb-1">
                    {label} *
                  </label>
                  <Input
                    type="number"
                    min="0"
                    value={stats[key]}
                    onChange={(e) => setStats(prev => ({ ...prev, [key]: e.target.value }))}
                  />
                </div>
              ))}

              <div className="col-span-3">
                <label className="block text-sm font-medium text-muted-foreground mb-1">
                  Equipment List
                </label>
                <select
                  value=""
                  onChange={(e) => addEquipment([e.target.value])}
                  className="w-full p-2 border rounded-md"
                >
                  <option value="">Available equipment</option>
                  {equipmentOptions({})}
                </select>
                <div className="mt-2 flex flex-wrap gap-2">
                  {equipment.filter(row => !row.gang_origin_id && !row.gang_type_id).map((row) => (
                    <Chip key={row.equipment_id} onRemove={() => removeEquipment(row)}>
                      {equipmentName(row.equipment_id)}
                    </Chip>
                  ))}
                </div>
              </div>

              {(['gang_origin_id', 'gang_type_id'] as const).map((scope) => (
                <div key={scope} className="col-span-3">
                  <div className="flex items-center justify-between mb-2">
                    <label className="block text-sm font-medium text-muted-foreground">
                      {scopes[scope].title}
                    </label>
                    <Button
                      type="button"
                      onClick={() => setScopeDraft({ scope, scopeId: '', equipmentIds: [] })}
                      variant="outline"
                      size="sm"
                    >
                      Add Equipment
                    </Button>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {equipment.filter(row => row[scope]).map((row) => (
                      <Chip key={`${row[scope]}-${row.equipment_id}`} onRemove={() => removeEquipment(row)}>
                        <strong>{scopes[scope].nameOf(row[scope])}</strong> - {equipmentName(row.equipment_id)}
                      </Chip>
                    ))}
                  </div>
                </div>
              ))}

              <div className="col-span-3">
                <label className="block text-sm font-medium text-muted-foreground mb-1">
                  Special Rules
                </label>
                <Input
                  type="text"
                  value={specialRules}
                  onChange={(e) => setSpecialRules(e.target.value)}
                  placeholder="Enter special rules, separated by commas (e.g. Agile, Wheeled)"
                />
                <p className="text-sm text-muted-foreground mt-1">
                  Separate multiple rules with commas
                </p>
              </div>

              <div className="col-span-3">
                <div className="flex items-center justify-between mb-2">
                  <label className="block text-sm font-medium text-muted-foreground">
                    Hardpoints
                  </label>
                  <Button
                    type="button"
                    onClick={() => setHardpoints(prev => [...prev, { operated_by: '', arcs: [], location: '' }])}
                    variant="outline"
                    size="sm"
                  >
                    Add Hardpoint
                  </Button>
                </div>

                {hardpoints.length === 0 && (
                  <p className="text-sm text-muted-foreground italic py-4">No hardpoints configured</p>
                )}

                <div className="space-y-4">
                  {hardpoints.map((hardpoint, index) => (
                    <div key={index} className="border rounded-md p-4">
                      <div className="flex justify-between items-center mb-3">
                        <Badge variant="default">Hardpoint {index + 1}</Badge>
                        <Button
                          type="button"
                          onClick={() => setHardpoints(prev => prev.filter((_, i) => i !== index))}
                          variant="destructive"
                          size="sm"
                        >
                          Delete
                        </Button>
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                        <div>
                          <label className="block text-xs font-medium text-muted-foreground mb-1">
                            Operated By
                          </label>
                          <select
                            value={hardpoint.operated_by}
                            onChange={(e) => updateHardpoint(index, {
                              operated_by: e.target.value as VehicleTypeHardpoint['operated_by']
                            })}
                            className="w-full p-2 border rounded-md text-sm"
                          >
                            <option value="">Not specified</option>
                            <option value="crew">Crew</option>
                            <option value="passenger">Passenger</option>
                          </select>
                        </div>

                        <div>
                          <label className="block text-xs font-medium text-muted-foreground mb-1">
                            Location
                          </label>
                          <Input
                            type="text"
                            value={hardpoint.location}
                            onChange={(e) => updateHardpoint(index, { location: e.target.value })}
                            placeholder="e.g. hull, rear platform"
                          />
                        </div>

                        <div>
                          <label className="block text-xs font-medium text-muted-foreground mb-1">
                            Fire Arcs
                          </label>
                          <div className="flex flex-wrap gap-3 min-h-10 items-center">
                            {ARCS.map((arc) => (
                              <label key={arc} className="flex items-center gap-2 text-sm cursor-pointer">
                                <Checkbox
                                  checked={hardpoint.arcs.includes(arc)}
                                  onCheckedChange={(checked) => updateHardpoint(index, {
                                    arcs: checked
                                      ? [...hardpoint.arcs, arc]
                                      : hardpoint.arcs.filter(other => other !== arc)
                                  })}
                                />
                                {arc}
                              </label>
                            ))}
                          </div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </fieldset>
      </Modal>

      {scopeDraft && (
        <Modal
          title={scopes[scopeDraft.scope].title}
          onClose={() => setScopeDraft(null)}
          onConfirm={() => addEquipment(scopeDraft.equipmentIds, { [scopeDraft.scope]: scopeDraft.scopeId })}
          confirmText="Add"
          confirmDisabled={scopeDraft.equipmentIds.length === 0}
          width="lg"
        >
          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-muted-foreground mb-1">
                {scopes[scopeDraft.scope].label}
              </label>
              <select
                value={scopeDraft.scopeId}
                // What can be added depends on the gang, so the picks start over
                onChange={(e) => setScopeDraft({ ...scopeDraft, scopeId: e.target.value, equipmentIds: [] })}
                className="w-full p-2 border rounded-md"
              >
                <option value="">Select a {scopes[scopeDraft.scope].label.toLowerCase()}</option>
                {scopes[scopeDraft.scope].options}
              </select>
            </div>

            <div>
              <label className="block text-sm font-medium text-muted-foreground mb-1">
                Equipment
              </label>
              <select
                value=""
                onChange={(e) => setScopeDraft({
                  ...scopeDraft,
                  equipmentIds: [...scopeDraft.equipmentIds, e.target.value]
                })}
                className="w-full p-2 border rounded-md"
                disabled={!scopeDraft.scopeId}
              >
                <option value="">Select equipment</option>
                {equipmentOptions({ [scopeDraft.scope]: scopeDraft.scopeId }, scopeDraft.equipmentIds)}
              </select>
              <div className="mt-2 flex flex-wrap gap-2">
                {scopeDraft.equipmentIds.map((id) => (
                  <Chip
                    key={id}
                    onRemove={() => setScopeDraft({
                      ...scopeDraft,
                      equipmentIds: scopeDraft.equipmentIds.filter(other => other !== id)
                    })}
                  >
                    {equipmentName(id)}
                  </Chip>
                ))}
              </div>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
