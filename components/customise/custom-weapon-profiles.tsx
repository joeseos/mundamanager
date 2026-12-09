'use client';

import { useState, useCallback, memo } from 'react';
import { Button } from '@/components/ui/button';
import { InfoTooltip } from '@/components/ui/info-tooltip';
import { HiX } from "react-icons/hi";
import { LuChevronUp, LuChevronDown } from "react-icons/lu";
import { WeaponProfileFields } from '@/components/ui/weapon-profile-fields';
import { WeaponProfileInput, emptyWeaponProfile } from '@/types/equipment';

/**
 * A custom weapon profile is the admin form shape plus the row id. Sharing
 * WeaponProfileInput keeps every stat a plain string, which is what the NOT NULL
 * columns on custom_weapon_profiles need — only lethality and traits are nullable.
 */
export type CustomWeaponProfile = WeaponProfileInput & { id?: string };

/** An ammo profile's name without its leading "- " (spaces around the dash too). */
const withoutDash = (name: string | null) => (name ?? '').replace(/^\s*-\s*/, '');

/** Ammo shows as a row under its target weapon, which the fighter card reads from the "- " prefix. */
const ammoName = (name: string | null) => (withoutDash(name) ? `- ${withoutDash(name)}` : '');

/** Profiles with the target weapon removed: the first becomes the weapon's main profile, the rest stay rows under it. */
export const withoutTargetWeapon = (profiles: CustomWeaponProfile[]): CustomWeaponProfile[] =>
  profiles.map((p, i) => ({ ...p, weapon_group_id: null, profile_name: i === 0 ? withoutDash(p.profile_name) : p.profile_name }));

export interface AvailableWeapon {
  id: string;
  name: string;
  is_custom?: boolean;
  category?: string;
}

interface CustomWeaponProfilesProps {
  profiles: CustomWeaponProfile[];
  onProfilesChange: (profiles: CustomWeaponProfile[]) => void;
  disabled?: boolean;
  availableWeapons?: AvailableWeapon[];
  showTargetWeapon?: boolean;
  /** N26 statline: SR, LR, Str, AP, Lethality. N23: Rng S/L, Acc S/L, Str, AP, D, Am. */
  usesLethality?: boolean;
}

interface ProfileCardProps {
  profile: CustomWeaponProfile;
  index: number;
  isFirst: boolean;
  isLast: boolean;
  usesLethality: boolean;
  isAmmo: boolean;
  onUpdate: (index: number, field: keyof CustomWeaponProfile, value: string | number) => void;
  onDelete: (index: number) => void;
  onMoveUp: (index: number) => void;
  onMoveDown: (index: number) => void;
}

const ProfileCard = memo(({ profile, index, isFirst, isLast, usesLethality, isAmmo, onUpdate, onDelete, onMoveUp, onMoveDown }: ProfileCardProps) => {
  return (
    <div className="border rounded-lg p-3 space-y-3">
      <div className="flex justify-between items-center">
        <h5 className="text-sm font-medium">
          Profile {index + 1} {profile.profile_name ? `- ${withoutDash(profile.profile_name)}` : ''}
        </h5>
        <div className="flex gap-2">
          <Button
            type="button"
            onClick={() => onMoveUp(index)}
            variant="outline"
            size="sm"
            disabled={isFirst}
            title="Move up"
          >
            <LuChevronUp className="h-4 w-4" />
          </Button>
          <Button
            type="button"
            onClick={() => onMoveDown(index)}
            variant="outline"
            size="sm"
            disabled={isLast}
            title="Move down"
          >
            <LuChevronDown className="h-4 w-4" />
          </Button>
          <Button
            type="button"
            onClick={() => onDelete(index)}
            variant="destructive"
            size="sm"
          >
            Delete
          </Button>
        </div>
      </div>

      <div className="space-y-3">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <label className="block text-xs font-medium text-muted-foreground">
              Profile Name *
            </label>
            <InfoTooltip ariaLabel="About the profile name">
              {isAmmo ? (
                <>This name will be displayed on the fighter card as a row under the target weapon.</>
              ) : (
                <>This name will be displayed on the fighter card next to the weapon stats. If the weapon has only one profile, it&apos;s suggested to name it the same as the weapon name. For multiple profiles, use descriptive names like &quot;- gas shells&quot; or &quot;- shatter shells&quot;.</>
              )}
            </InfoTooltip>
          </div>
          {isAmmo ? (
            <div className="flex items-center w-full border rounded-md text-sm focus-within:ring-1 focus-within:ring-ring">
              <span className="pl-2 text-muted-foreground select-none" aria-hidden="true">-</span>
              <input
                type="text"
                value={withoutDash(profile.profile_name)}
                onChange={(e) => onUpdate(index, 'profile_name', ammoName(e.target.value))}
                className="w-full p-2 pl-1 rounded-md bg-transparent focus:outline-hidden"
                placeholder="e.g. Dum Dum Rounds"
              />
            </div>
          ) : (
            <input
              type="text"
              value={profile.profile_name || ''}
              onChange={(e) => onUpdate(index, 'profile_name', e.target.value)}
              className="w-full p-2 border rounded-md text-sm"
              placeholder="e.g. Single Shot, Rapid Fire"
            />
          )}
        </div>

        {/* Which stats the edition uses is decided once in WeaponProfileFields,
            shared with the admin equipment modals. */}
        <WeaponProfileFields
          profile={profile}
          index={index}
          onChange={onUpdate}
          usesLethality={usesLethality}
        />

        <div>
          <label className="block text-xs font-medium text-muted-foreground mb-1">
            Traits (Optional)
          </label>
          <input
            type="text"
            value={profile.traits || ''}
            onChange={(e) => onUpdate(index, 'traits', e.target.value)}
            className="w-full p-2 border rounded-md text-sm"
            placeholder="e.g. Rapid Fire (1), Blast (3&quot;)"
          />
        </div>
      </div>
    </div>
  );
});

ProfileCard.displayName = 'ProfileCard';

export function CustomWeaponProfiles({ profiles, onProfilesChange, disabled = false, availableWeapons, showTargetWeapon = false, usesLethality = false }: CustomWeaponProfilesProps) {
  const [selectedCategory, setSelectedCategory] = useState('');
  const [storedTargetWeaponId, setStoredTargetWeaponId] = useState<string | null>(
    () => (profiles.length > 0 ? profiles[0].weapon_group_id ?? null : null)
  );

  const nextTargetWeaponId = profiles[0]?.weapon_group_id ?? null;
  if (profiles.length > 0 && nextTargetWeaponId !== storedTargetWeaponId) {
    setStoredTargetWeaponId(nextTargetWeaponId);
  }

  const targetWeaponId = profiles.length > 0 ? profiles[0].weapon_group_id ?? storedTargetWeaponId : storedTargetWeaponId;
  const targetWeapon = targetWeaponId
    ? availableWeapons?.find(w => w.id === targetWeaponId) ?? { id: targetWeaponId, name: 'Unknown weapon' }
    : null;

  const categories = availableWeapons
    ? Array.from(new Set(availableWeapons.map(w => w.category).filter(Boolean))).sort()
    : [];

  const filteredWeapons = availableWeapons?.filter(w => w.category === selectedCategory) || [];

  const handleSetTargetWeapon = (weaponId: string) => {
    if (!weaponId) return;
    setStoredTargetWeaponId(weaponId);
    if (profiles.length > 0) {
      const updated = profiles.map(p => ({ ...p, weapon_group_id: weaponId, profile_name: ammoName(p.profile_name) }));
      onProfilesChange(updated);
    }
    setSelectedCategory('');
  };

  const handleClearTargetWeapon = () => {
    setStoredTargetWeaponId(null);
    if (profiles.length > 0) {
      onProfilesChange(withoutTargetWeapon(profiles));
    }
  };

  const handleAddProfile = () => {
    const newProfile: CustomWeaponProfile = {
      ...emptyWeaponProfile(profiles.length),
      weapon_group_id: targetWeaponId || null,
    };
    onProfilesChange([...profiles, newProfile]);
  };

  const handleUpdateProfile = useCallback((index: number, field: keyof CustomWeaponProfile, value: string | number) => {
    const updatedProfiles = [...profiles];
    updatedProfiles[index] = {
      ...updatedProfiles[index],
      [field]: value
    };
    onProfilesChange(updatedProfiles);
  }, [profiles, onProfilesChange]);

  const handleDeleteProfile = useCallback((index: number) => {
    const updatedProfiles = profiles.filter((_, i) => i !== index);
    updatedProfiles.forEach((profile, i) => {
      profile.sort_order = i;
    });
    onProfilesChange(updatedProfiles);
  }, [profiles, onProfilesChange]);

  const handleMoveUp = useCallback((index: number) => {
    if (index === 0) return;

    const updatedProfiles = [...profiles];
    const temp = updatedProfiles[index - 1];
    updatedProfiles[index - 1] = updatedProfiles[index];
    updatedProfiles[index] = temp;

    updatedProfiles.forEach((profile, i) => {
      profile.sort_order = i;
    });

    onProfilesChange(updatedProfiles);
  }, [profiles, onProfilesChange]);

  const handleMoveDown = useCallback((index: number) => {
    if (index === profiles.length - 1) return;

    const updatedProfiles = [...profiles];
    const temp = updatedProfiles[index + 1];
    updatedProfiles[index + 1] = updatedProfiles[index];
    updatedProfiles[index] = temp;

    updatedProfiles.forEach((profile, i) => {
      profile.sort_order = i;
    });

    onProfilesChange(updatedProfiles);
  }, [profiles, onProfilesChange]);

  if (disabled) {
    return null;
  }

  return (
    <div className="space-y-4">
      {showTargetWeapon && availableWeapons && availableWeapons.length > 0 && (
        <div>
          <div className="flex items-center gap-2 mb-1">
            <label className="block text-xs font-medium text-muted-foreground">
              Target Weapon
            </label>
            <InfoTooltip ariaLabel="About the target weapon">
              Attach all profiles to an existing weapon. Use this for ammunition — the profiles will appear under the selected weapon when both are equipped on a fighter.
            </InfoTooltip>
          </div>

          {targetWeapon ? (
            <div className="flex flex-wrap gap-2 mt-1">
              <div className="bg-muted px-3 py-1 rounded-full flex items-center text-sm">
                <span>{targetWeapon.name}{targetWeapon.is_custom ? ' (Custom)' : ''}</span>
                <button
                  type="button"
                  onClick={handleClearTargetWeapon}
                  className="ml-2 text-gray-500 hover:text-muted-foreground focus:outline-hidden"
                >
                  <HiX size={14} />
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <select
                value={selectedCategory}
                onChange={(e) => setSelectedCategory(e.target.value)}
                className="w-full p-2 border rounded-md text-sm"
              >
                <option value="">Select a weapon category</option>
                {categories.map((cat) => (
                  <option key={cat} value={cat}>{cat}</option>
                ))}
              </select>

              <select
                value=""
                onChange={(e) => handleSetTargetWeapon(e.target.value)}
                className="w-full p-2 border rounded-md text-sm"
                disabled={!selectedCategory}
              >
                <option value="">Select a weapon</option>
                {filteredWeapons.map((weapon) => (
                  <option key={weapon.id} value={weapon.id}>
                    {weapon.name}{weapon.is_custom ? ' (Custom)' : ''}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      )}

      <div className="flex justify-between items-center">
        <h4 className="text-sm font-medium text-muted-foreground">Weapon Profiles</h4>
        <Button
          type="button"
          onClick={handleAddProfile}
          variant="default"
          size="sm"
        >
          Add Profile
        </Button>
      </div>

      {profiles.length === 0 ? (
        <p className="text-sm text-muted-foreground italic">No weapon profiles added yet.</p>
      ) : (
        <div className="space-y-3">
          {profiles.map((profile, index) => (
            <ProfileCard
              key={index}
              profile={profile}
              index={index}
              isFirst={index === 0}
              isLast={index === profiles.length - 1}
              usesLethality={usesLethality}
              isAmmo={!!targetWeaponId}
              onUpdate={handleUpdateProfile}
              onDelete={handleDeleteProfile}
              onMoveUp={handleMoveUp}
              onMoveDown={handleMoveDown}
            />
          ))}
        </div>
      )}
    </div>
  );
}
