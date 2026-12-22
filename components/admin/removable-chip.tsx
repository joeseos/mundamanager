import { HiX } from "react-icons/hi";

/** A rounded label with an × that removes it, as in the admin editors' selected-item lists. */
export function RemovableChip({ label, onRemove }: { label: React.ReactNode; onRemove: () => void }) {
  return (
    <div className="flex items-center gap-1 px-2 py-1 rounded-full text-sm bg-muted">
      <span>{label}</span>
      <button
        type="button"
        onClick={onRemove}
        className="hover:text-red-500 focus:outline-hidden"
      >
        <HiX className="h-4 w-4" />
      </button>
    </div>
  );
}
