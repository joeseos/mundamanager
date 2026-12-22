import { getSkillSetGroupLabel, getSkillSetRank } from "@/utils/skillSetRank";

interface SkillSetOption {
  id: string;
  skill_type: string;
}

/** A skill set dropdown grouped by the edition's skill set rank bands (Primary, Secondary, …). */
export function SkillSetSelect({
  skillTypes, editionSlug, value, onChange, placeholder = 'Select a skill set', className = 'w-full p-2 border rounded-md', disabled,
}: {
  skillTypes: SkillSetOption[];
  editionSlug?: string | null;
  value: string;
  onChange: (id: string) => void;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
}) {
  const skillSetRank = getSkillSetRank(editionSlug);
  const rankOf = (type: SkillSetOption) => skillSetRank[type.skill_type.toLowerCase()] ?? Infinity;

  const groups: Record<string, SkillSetOption[]> = {};
  [...skillTypes]
    .sort((a, b) => rankOf(a) - rankOf(b))
    .forEach(type => {
      const groupLabel = getSkillSetGroupLabel(rankOf(type));
      (groups[groupLabel] ??= []).push(type);
    });

  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={className} disabled={disabled}>
      <option value="">{placeholder}</option>
      {Object.entries(groups).map(([groupLabel, list]) => (
        <optgroup key={groupLabel} label={groupLabel}>
          {list.map(type => (
            <option key={type.id} value={type.id}>
              {type.skill_type}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
