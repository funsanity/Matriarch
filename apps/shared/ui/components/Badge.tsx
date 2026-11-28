import type { ReactNode } from 'react';

export type Tone = 'neutral' | 'primary' | 'success' | 'warning' | 'danger';

export function Badge({ tone = 'neutral', children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return <span className={`mx-badge mx-tone-${tone}`} title={title}>{children}</span>;
}

/** 记忆状态 → 徽标色。 */
export const STATUS_TONE: Record<string, Tone> = { pending: 'warning', active: 'success', expired: 'neutral', merged: 'primary', recycled: 'danger' };
