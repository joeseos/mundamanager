import { RemovableChip } from "@/components/admin/removable-chip";

/**
 * A dropdown that adds ids to a list shown as removable chips below it. labelOf names a chosen
 * id; an id it can't name (not loaded yet) shows no chip but stays in the list.
 */
export function SelectChipList({
  options, value, onChange, labelOf, placeholder, allowRepeats = false, disabled,
}: {
  options: { id: string; label: string }[];
  value: string[];
  onChange: (ids: string[]) => void;
  labelOf: (id: string) => string | undefined;
  placeholder: string;
  // A fighter can start with two of the same item
  allowRepeats?: boolean;
  disabled?: boolean;
}) {
  return (
    <>
      <select
        value=""
        onChange={(e) => {
          const id = e.target.value;
          if (id && (allowRepeats || !value.includes(id))) onChange([...value, id]);
        }}
        className="w-full p-2 border rounded-md"
        disabled={disabled}
      >
        <option value="">{placeholder}</option>
        {options
          .filter(option => allowRepeats || !value.includes(option.id))
          .map(option => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
      </select>

      <div className="mt-2 flex flex-wrap gap-2">
        {value.map((id, index) => {
          const label = labelOf(id);
          return label ? (
            <RemovableChip
              key={`${id}-${index}`}
              label={label}
              onRemove={() => onChange(value.filter((_, i) => i !== index))}
            />
          ) : null;
        })}
      </div>
    </>
  );
}
