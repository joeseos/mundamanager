'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { HiX } from "react-icons/hi";
import { toast } from 'sonner';
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import Modal from "@/components/ui/modal";
import { EditionSelect, useEditions, editionSlugOf } from '@/components/edition-select';
import { AdminFighterEffects } from "@/components/admin/admin-fighter-effects";
import { GangOriginOptions } from "@/components/admin/gang-scope-options";
import { SkillSetSelect } from "@/components/admin/skill-set-select";
import { hasSkillUserKindRestrictions } from '@/types/edition';
import type { EquipmentGrants } from '@/types/equipment';
import type { FighterEffectCategory, FighterEffectType } from '@/types/fighter-effect';
import { formatSkillUserKindSuffix } from '@/utils/skillSetComboboxOptions';

interface AdminSkillModalProps {
  mode: 'add' | 'edit';
  onClose: () => void;
}

const USER_KINDS = ['fighter', 'walker', 'vehicle'];

const NO_CATEGORIES: FighterEffectCategory[] = [];

interface SkillSet {
  id: string;
  skill_type: string;
  edition_id: string;
}

/** GET /api/admin/skills?id= */
interface SkillDetails {
  name: string;
  gang_origin_id: string | null;
  grants_equipment: EquipmentGrants | null;
  usable_by: string[] | null;
  effects: FighterEffectType[];
}

async function fetchJson(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to fetch ${url}`);
  return response.json();
}

/**
 * Add and Edit Skill. Edit first picks an existing skill and loads it into the
 * form; Add starts from a blank form. Both save every field. Skill sets are
 * added, renamed and deleted here too, next to the skill set dropdown.
 */
export function AdminSkillModal({ mode, onClose }: AdminSkillModalProps) {
  const isEdit = mode === 'edit';
  const queryClient = useQueryClient();

  const [editionId, setEditionId] = useState('');
  const [skillTypeId, setSkillTypeId] = useState('');
  // The new skill set's name in Add, the picked skill set's name in Edit
  const [skillSetName, setSkillSetName] = useState('');
  // The skill being edited; empty when adding
  const [selectedSkillId, setSelectedSkillId] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  const [name, setName] = useState('');
  const [gangOriginId, setGangOriginId] = useState('');
  const [usableBy, setUsableBy] = useState<string[]>([]);
  const [effects, setEffects] = useState<FighterEffectType[]>([]);
  const [grantedEquipmentIds, setGrantedEquipmentIds] = useState<string[]>([]);

  const { data: editions = [] } = useEditions();
  const editionSlug = editionSlugOf(editions, editionId);

  const { data: skillSets = [] } = useQuery<SkillSet[]>({
    queryKey: ['admin-skill-types'],
    queryFn: () => fetchJson('/api/admin/skill-types'),
    meta: { errorMessage: 'Failed to load skill sets' },
  });

  // Same request and key as the Fighter Type modals
  const { data: skillsInSet } = useQuery<{ skills: Array<{ id: string; skill_name: string; usable_by: string[] | null }> }>({
    queryKey: ['admin-skills', skillTypeId, editionId],
    queryFn: () => fetchJson(`/api/admin/skills?skill_type_id=${skillTypeId}&edition_id=${editionId}`),
    enabled: isEdit && !!skillTypeId,
    meta: { errorMessage: 'Failed to load skills' },
  });

  const { data: details, isError: detailsFailed } = useQuery<SkillDetails>({
    queryKey: ['admin-skill-details', selectedSkillId],
    queryFn: () => fetchJson(`/api/admin/skills?id=${selectedSkillId}`),
    enabled: !!selectedSkillId,
    // Every pick loads the row again: the save replaces every field, so an old copy would undo newer changes
    gcTime: 0,
    // A refetch on reconnect would overwrite unsaved edits
    staleTime: Infinity,
    meta: { errorMessage: 'Failed to load skill' },
  });

  // Fills the form each time details arrive. Every field is set, so nothing of the
  // previous skill can be saved onto this one.
  const [loadedDetails, setLoadedDetails] = useState<SkillDetails>();
  if (details && details !== loadedDetails) {
    setLoadedDetails(details);
    setName(details.name);
    setGangOriginId(details.gang_origin_id ?? '');
    setUsableBy(details.usable_by ?? []);
    setEffects(details.effects);
    setGrantedEquipmentIds(details.grants_equipment?.options.map(option => option.equipment_id) ?? []);
  }

  // If the reload after a save fails, the form is stale: its new effects would be added again
  const showForm = !isEdit || (!!details && !detailsFailed);

  const { data: gangOrigins = [] } = useQuery<Array<{ id: string; origin_name: string; edition_id: string }>>({
    queryKey: ['admin-gang-origins'],
    queryFn: () => fetchJson('/api/admin/gang-origins'),
  });

  const { data: allEquipment = [] } = useQuery<Array<{ id: string; equipment_name: string; edition_id: string }>>({
    queryKey: ['admin-equipment-slim'],
    queryFn: () => fetchJson('/api/admin/equipment?slim=true'),
    meta: { errorMessage: 'Failed to load equipment' },
  });

  const { data: effectCategories = NO_CATEGORIES } = useQuery<FighterEffectCategory[]>({
    queryKey: ['admin-fighter-effect-categories'],
    queryFn: () => fetchJson('/api/admin/fighter-effects?categories=true'),
    select: (categories) => categories.filter(category => category.category_name === 'skills'),
    meta: { errorMessage: 'Failed to load effect categories' },
  });

  // The dropdowns offer the chosen edition only
  const inEdition = <T extends { edition_id: string }>(list: T[]) => list.filter(item => item.edition_id === editionId);

  const pickSkillSet = (id: string) => {
    setSkillTypeId(id);
    if (isEdit) {
      setSelectedSkillId('');
      setSkillSetName(skillSets.find(skillSet => skillSet.id === id)?.skill_type ?? '');
    }
  };

  const handleEditionChange = (newEditionId: string) => {
    setEditionId(newEditionId);
    pickSkillSet('');
    if (!isEdit) {
      // Picked from the edition being left
      setGangOriginId('');
      setUsableBy([]);
      setEffects([]);
      setGrantedEquipmentIds([]);
    }
  };

  /** Sends one change, then refreshes the lists. Resolves to the response, or null after an error toast. */
  const send = async (url: string, method: 'POST' | 'PATCH' | 'DELETE', body: object, done: string, failed: string) => {
    setIsSaving(true);
    try {
      const response = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(failed);
      const result = await response.json();
      toast.success(done);

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin-skill-types'] }),
        queryClient.invalidateQueries({ queryKey: ['admin-skills'] }),
        // Only after saving the skill: its new effects now have real ids
        method === 'PATCH' && url.startsWith('/api/admin/skills') && queryClient.invalidateQueries({ queryKey: ['admin-skill-details'] }),
      ]);
      return result;
    } catch (error) {
      console.error(`${failed}:`, error);
      toast.error(failed);
      return null;
    } finally {
      setIsSaving(false);
    }
  };

  const addSkillSet = async () => {
    const added = await send('/api/admin/skill-types', 'POST',
      { name: skillSetName.trim(), edition_id: editionId },
      'Skill set added successfully', 'Failed to add skill set');
    if (added) {
      setSkillTypeId(added.id);
      setSkillSetName('');
    }
  };

  const renameSkillSet = () => send('/api/admin/skill-types', 'PATCH',
    { id: skillTypeId, name: skillSetName.trim(), edition_id: editionId },
    'Skill set renamed successfully', 'Failed to rename skill set');

  const deleteSkillSet = async () => {
    if (await send('/api/admin/skill-types', 'DELETE', { id: skillTypeId },
      'Skill set deleted successfully', 'Failed to delete skill set')) pickSkillSet('');
  };

  const deleteSkill = async () => {
    if (await send('/api/admin/skills', 'DELETE', { id: selectedSkillId },
      'Skill deleted successfully', 'Failed to delete skill')) setSelectedSkillId('');
  };

  // Resolves to whether Modal should close: after Add, but Edit stays open for more changes.
  const handleSubmit = async (): Promise<boolean> => {
    const saved = await send(
      isEdit ? `/api/admin/skills?id=${selectedSkillId}` : '/api/admin/skills',
      isEdit ? 'PATCH' : 'POST',
      {
        name,
        skill_type_id: skillTypeId,
        edition_id: editionId,
        gang_origin_id: gangOriginId || null,
        usable_by: usableBy.length > 0 ? usableBy : null,
        // Skills only have fixed, free grants: no step lets a player pick or pay
        grants_equipment: grantedEquipmentIds.length > 0
          ? {
              selection_type: 'fixed',
              options: grantedEquipmentIds.map(equipment_id => ({ equipment_id, additional_cost: 0 }))
            }
          : null,
        effects,
        removed_effect_ids: details?.effects.map(effect => effect.id).filter(id => !effects.some(effect => effect.id === id)) ?? [],
      },
      isEdit ? 'Skill updated successfully' : 'Skill added successfully',
      isEdit ? 'Failed to update skill' : 'Failed to add skill'
    );
    return !!saved && !isEdit;
  };

  return (
    <Modal
      title={isEdit ? 'Edit Skill' : 'Add Skill'}
      helper="Fields marked with * are required."
      width="4xl"
      onClose={onClose}
      onConfirm={handleSubmit}
      confirmText={isEdit
        ? (isSaving ? 'Updating...' : 'Update Skill')
        : (isSaving ? 'Adding...' : 'Add Skill')}
      confirmDisabled={isSaving || !showForm || !skillTypeId || !name.trim()}
      onDelete={isEdit && showForm && !isSaving ? deleteSkill : undefined}
      deleteLabel="Delete Skill"
    >
      {/* Every control inside is disabled while a save runs */}
      <fieldset disabled={isSaving} className="min-w-0 space-y-4">
        <EditionSelect value={editionId} onChange={handleEditionChange} defaultToCurrent />

        <div>
          <label className="block text-sm font-medium text-muted-foreground mb-1">
            Skill Set *
          </label>
          <SkillSetSelect
            skillTypes={inEdition(skillSets)}
            editionSlug={editionSlug}
            value={skillTypeId}
            onChange={pickSkillSet}
          />
        </div>

        {(!isEdit || skillTypeId) && (
          <div>
            <label className="block text-sm font-medium text-muted-foreground mb-1">
              {isEdit ? 'Rename Skill Set' : 'New Skill Set'}
            </label>
            <div className="flex flex-wrap gap-2">
              <Input
                type="text"
                value={skillSetName}
                onChange={(e) => setSkillSetName(e.target.value)}
                placeholder="E.g. Bravado, Finesse"
                className="flex-1 min-w-48"
              />
              <Button
                type="button"
                variant="outline"
                onClick={isEdit ? renameSkillSet : addSkillSet}
                disabled={!editionId || !skillSetName.trim()}
              >
                {isEdit ? 'Rename Skill Set' : 'Add Skill Set'}
              </Button>
              {isEdit && (
                <Button type="button" variant="destructive" onClick={deleteSkillSet}>
                  Delete Skill Set
                </Button>
              )}
            </div>
          </div>
        )}

        {isEdit && (
          <div>
            <label className="block text-sm font-medium text-muted-foreground mb-1">
              Select Skill to Edit *
            </label>
            <select
              value={selectedSkillId}
              onChange={(e) => setSelectedSkillId(e.target.value)}
              className="w-full p-2 border rounded-md"
              disabled={!skillsInSet}
            >
              <option value="">Select a skill</option>
              {skillsInSet?.skills.map((skill) => (
                <option key={skill.id} value={skill.id}>
                  {skill.skill_name}{formatSkillUserKindSuffix(skill.usable_by)}
                </option>
              ))}
            </select>
          </div>
        )}

        {showForm && (
          <div className="space-y-4 border-t pt-4">
            <div>
              <label className="block text-sm font-medium text-muted-foreground mb-1">
                Skill Name *
              </label>
              <Input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="E.g. Restrain, Killing Blow"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-muted-foreground mb-1">
                Gang Origin (Optional)
              </label>
              <select
                value={gangOriginId}
                onChange={(e) => setGangOriginId(e.target.value)}
                className="w-full p-2 border rounded-md"
              >
                <option value="">No gang origin restriction</option>
                <GangOriginOptions origins={inEdition(gangOrigins)} />
              </select>
            </div>

            {hasSkillUserKindRestrictions(editionSlug) && (
              <div>
                <label className="block text-sm font-medium text-muted-foreground mb-1">
                  Usable by
                </label>
                <div className="flex flex-wrap gap-4 mb-2">
                  {USER_KINDS.map((kind) => (
                    <label key={kind} className="flex items-center gap-2 text-sm font-medium capitalize">
                      <Checkbox
                        checked={usableBy.includes(kind)}
                        onCheckedChange={(checked) => setUsableBy(
                          USER_KINDS.filter(other => other === kind ? checked : usableBy.includes(other))
                        )}
                      />
                      {kind}
                    </label>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  None checked: no restriction. Vehicle includes Walkers.
                </p>
              </div>
            )}

            <div className="border-t pt-4">
              <label className="block text-sm font-medium mb-1">
                Skill Effects
              </label>
              <p className="text-xs text-muted-foreground mb-3">
                These effects will be automatically applied when a fighter acquires this skill
              </p>
              <AdminFighterEffects
                equipmentId={selectedSkillId || undefined}
                isSkill
                editionId={editionId}
                fighterEffects={effects}
                fighterEffectCategories={effectCategories}
                onChange={setEffects}
              />
            </div>

            <div className="border-t pt-4">
              <label className="block text-sm font-medium mb-1">
                Grants Equipment
              </label>
              <p className="text-xs text-muted-foreground mb-3">
                Given free with this skill and removed with it. It cannot be sold or moved to the stash.
              </p>
              <select
                value=""
                onChange={(e) => setGrantedEquipmentIds([...grantedEquipmentIds, e.target.value])}
                className="w-full p-2 border rounded-md"
              >
                <option value="">Select equipment to add</option>
                {inEdition(allEquipment)
                  .filter(item => !grantedEquipmentIds.includes(item.id))
                  .map((item) => (
                    <option key={item.id} value={item.id}>{item.equipment_name}</option>
                  ))}
              </select>
              <div className="mt-2 flex flex-wrap gap-2">
                {grantedEquipmentIds.map((id) => (
                  <div key={id} className="flex items-center gap-1 px-2 py-1 rounded-full text-sm bg-muted">
                    <span>{allEquipment.find(item => item.id === id)?.equipment_name ?? '…'}</span>
                    <button
                      type="button"
                      onClick={() => setGrantedEquipmentIds(grantedEquipmentIds.filter(other => other !== id))}
                      className="hover:text-red-500 focus:outline-hidden"
                      title="Remove"
                    >
                      <HiX className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </fieldset>
    </Modal>
  );
}
