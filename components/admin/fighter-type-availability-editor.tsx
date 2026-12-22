import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import Modal from '@/components/ui/modal';
import { RemovableChip } from "@/components/admin/removable-chip";
import { GangScopeLists, GangScopeSelects, formatGangScope, gangScopeKey } from "@/components/admin/gang-scope-options";
import { FighterTypeGrant } from "@/types/fighter-type";

// Omits excluded, as fighter_type_availability_scope_uidx does, so a grant and a deny for one
// scope collide.
const availabilityKey = (rule: FighterTypeGrant) =>
  `${rule.fighter_type_id ?? ''}|${rule.fighter_subtype ?? ''}|${gangScopeKey(rule)}`;

/**
 * The Gang Availability section of the admin fighter type editor:
 * fighter_type_availability grants and denies for this fighter type, and
 * blanket deny rules on the subtypes it carries (subtypeOptions).
 */
export function FighterTypeAvailabilityEditor({
  rules, onAdd, onRemove, disabled, fighterTypeId, subtypeOptions, labelLists, selectLists,
}: {
  rules: FighterTypeGrant[];
  onAdd: (rule: FighterTypeGrant) => void;
  onRemove: (rule: FighterTypeGrant) => void;
  disabled: boolean;
  // Null for a fighter type not saved yet; the save fills in its id
  fighterTypeId: string | null;
  subtypeOptions: string[];
  // Every edition's names label a saved rule; the dialog offers only the edition's own.
  labelLists: GangScopeLists;
  selectLists: GangScopeLists & { editionSlug?: string | null };
}) {
  const [showDialog, setShowDialog] = useState(false);
  const [ruleTarget, setRuleTarget] = useState<'type' | 'subtype'>('type');
  const [ruleFighterSubtype, setRuleFighterSubtype] = useState('');
  const [ruleGangType, setRuleGangType] = useState('');
  const [ruleGangOrigin, setRuleGangOrigin] = useState('');
  const [ruleGangSubtype, setRuleGangSubtype] = useState('');
  const [ruleExcluded, setRuleExcluded] = useState(false);

  const closeDialog = () => {
    setShowDialog(false);
    setRuleTarget('type');
    setRuleFighterSubtype('');
    setRuleGangType('');
    setRuleGangOrigin('');
    setRuleGangSubtype('');
    setRuleExcluded(false);
  };

  // Modal closes the dialog itself unless this returns false.
  const handleAdd = () => {
    const rule: FighterTypeGrant = {
      fighter_type_id: ruleTarget === 'subtype' ? null : fighterTypeId,
      fighter_subtype: ruleTarget === 'subtype' ? ruleFighterSubtype : null,
      gang_type_id: ruleGangType || null,
      gang_origin_id: ruleGangOrigin || null,
      gang_subtype_id: ruleGangSubtype || null,
      excluded: ruleTarget === 'subtype' ? true : ruleExcluded
    };

    if (rules.some(r => availabilityKey(r) === availabilityKey(rule))) {
      toast.error('That combination is already on the list');
      return false;
    }

    onAdd(rule);
  };

  return (
    <div>
      <label className="block text-sm font-medium text-muted-foreground mb-1">
        Gang Availability
      </label>
      <Button
        onClick={() => setShowDialog(true)}
        variant="outline"
        size="sm"
        className="mb-2"
        disabled={disabled}
      >
        Add Rule
      </Button>

      {rules.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {rules.map((rule) => {
            const scope = formatGangScope(rule, labelLists);
            const target = rule.fighter_subtype
              ? `Deny '${rule.fighter_subtype}'`
              : rule.excluded ? 'Deny' : 'Grant';

            return (
              <RemovableChip
                key={availabilityKey(rule)}
                label={`${target} — ${scope}`}
                onRemove={() => onRemove(rule)}
              />
            );
          })}
        </div>
      )}

      {showDialog && (
        <Modal
          title="Gang Availability Rule"
          helper="Grants add this fighter type to gangs matching the scope. Denies remove it, but only from the gang's own gang type, and never a fighter another rule granted."
          onClose={closeDialog}
          onConfirm={handleAdd}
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
                <option value="subtype" disabled={subtypeOptions.length === 0}>
                  Any fighter with subtype…
                </option>
              </select>
              {subtypeOptions.length === 0 && (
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
                  {subtypeOptions.map((subtype) => (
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
              {...selectLists}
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
  );
}
