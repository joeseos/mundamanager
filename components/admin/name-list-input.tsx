import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RemovableChip } from "@/components/admin/removable-chip";

/** Names typed in one at a time and shown as removable chips, kept in the order added. */
export function NameListInput({
  label,
  placeholder,
  names,
  onChange,
}: {
  label: string;
  placeholder: string;
  names: string[];
  onChange: (names: string[]) => void;
}) {
  const [newName, setNewName] = useState('');

  const handleAdd = () => {
    const name = newName.trim();
    if (!name) return;
    if (names.some(existing => existing.toLowerCase() === name.toLowerCase())) {
      toast.error(`${name} is already in the list`);
      return;
    }
    onChange([...names, name]);
    setNewName('');
  };

  return (
    <div>
      <label className="block text-sm font-medium text-muted-foreground mb-1">
        {label}
      </label>
      <div className="flex gap-2 mb-2">
        <Input
          type="text"
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleAdd();
            }
          }}
          placeholder={placeholder}
          className="flex-1"
        />
        <Button
          onClick={handleAdd}
          variant="outline"
          size="sm"
          disabled={!newName.trim()}
        >
          Add
        </Button>
      </div>
      {names.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {names.map((name, idx) => (
            <RemovableChip
              key={name}
              label={name}
              onRemove={() => onChange(names.filter((_, i) => i !== idx))}
            />
          ))}
        </div>
      )}
    </div>
  );
}
