export interface ChipOption { value: string; label: string; count?: number }

/** 单选或多选筛选标签。 */
export function Chips({ options, value, onChange, multi = false, label }: {
  options: ChipOption[];
  value: string | string[];
  onChange(v: string | string[]): void;
  multi?: boolean;
  label?: string;
}) {
  const selected = new Set(Array.isArray(value) ? value : [value]);
  const toggle = (v: string) => {
    if (!multi) return onChange(v);
    const next = new Set(selected);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    onChange([...next]);
  };
  return (
    <div className="mx-chips" role="group" aria-label={label}>
      {label && <span className="mx-chips-label">{label}</span>}
      {options.map((o) => (
        <button key={o.value} type="button" className={`mx-chip${selected.has(o.value) ? ' is-on' : ''}`} aria-pressed={selected.has(o.value)} onClick={() => toggle(o.value)}>
          {o.label}
          {o.count !== undefined && <span className="mx-chip-count">{o.count}</span>}
        </button>
      ))}
    </div>
  );
}
