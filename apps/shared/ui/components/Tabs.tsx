import { useId, type ReactNode } from 'react';

export function Tabs<K extends string>({ tabs, active, onChange }: { tabs: { key: K; label: ReactNode; count?: number }[]; active: K; onChange(k: K): void }) {
  const id = useId();
  return (
    <div className="mx-tabs" role="tablist">
      {tabs.map((tab) => (
        <button key={tab.key} id={`${id}-${tab.key}`} type="button" role="tab" aria-selected={tab.key === active} className={`mx-tab${tab.key === active ? ' is-on' : ''}`} onClick={() => onChange(tab.key)}>
          {tab.label}
          {tab.count !== undefined && tab.count > 0 && <span className="mx-tab-count">{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}
