import type { ReactNode } from 'react';
import { useT } from '../i18n';

export function EmptyState({ title, hint, action }: { title?: string; hint?: ReactNode; action?: ReactNode }) {
  const t = useT();
  return (
    <div className="mx-empty" role="status">
      <svg width="40" height="40" viewBox="0 0 40 40" aria-hidden="true">
        <rect x="6" y="9" width="28" height="22" rx="5" fill="none" stroke="currentColor" strokeWidth="2" opacity=".35" />
        <path d="M12 17h16M12 23h10" stroke="currentColor" strokeWidth="2" strokeLinecap="round" opacity=".35" />
      </svg>
      <div className="mx-empty-title">{title ?? t('common.empty')}</div>
      {hint && <div className="mx-empty-hint">{hint}</div>}
      {action}
    </div>
  );
}
