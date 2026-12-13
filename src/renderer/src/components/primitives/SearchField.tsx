import { Search, X } from "lucide-react";
import { useRef } from "react";

export function SearchField({ label, value, onChange }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const field = useRef<HTMLInputElement>(null);
  return (
    <div className="search-field">
      <Search size={15} aria-hidden="true" />
      <input ref={field} aria-label={label} placeholder={label} value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Escape") onChange(""); }} />
      {value && (
        <button aria-label="Clear search" onClick={() => { onChange(""); field.current?.focus(); }}>
          <X size={14} />
        </button>
      )}
    </div>
  );
}
