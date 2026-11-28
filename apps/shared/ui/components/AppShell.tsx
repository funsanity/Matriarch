import type { ReactNode } from 'react';
import { useT } from '../i18n';
import { Logo } from '../logo';

export interface NavItem {
  key: string;
  label: ReactNode;
  href?: string;
  onClick?(): void;
  active?: boolean;
  badge?: number;
  group?: string;
}

/** 页面骨架：顶栏（品牌 + 右侧插槽）、提醒条、侧栏导航、主区。 */
export function AppShell({ nav, topRight, banner, children, subtitle }: { nav: NavItem[]; topRight?: ReactNode; banner?: ReactNode; children: ReactNode; subtitle?: ReactNode }) {
  const t = useT();
  const groups: { name?: string; items: NavItem[] }[] = [];
  for (const item of nav) {
    const last = groups[groups.length - 1];
    if (last && last.name === item.group) last.items.push(item);
    else groups.push({ name: item.group, items: [item] });
  }
  return (
    <div className="mx-app">
      <header className="mx-top">
        <a className="mx-brand" href="#/">
          <Logo size={26} />
          <span className="mx-brand-name">{t('app.name')}</span>
          {subtitle && <span className="mx-brand-sub">{subtitle}</span>}
        </a>
        <div className="mx-top-right">{topRight}</div>
      </header>
      {banner}
      <div className="mx-body">
        <nav className="mx-nav" aria-label="main">
          {groups.map((g, gi) => (
            <div key={gi} className="mx-nav-group">
              {g.name && <div className="mx-nav-title">{g.name}</div>}
              {g.items.map((n) => (
                <a key={n.key} href={n.href ?? '#'} className={`mx-nav-item${n.active ? ' is-on' : ''}`} aria-current={n.active ? 'page' : undefined}
                  onClick={n.onClick ? (e) => { e.preventDefault(); n.onClick!(); } : undefined}>
                  <span>{n.label}</span>
                  {n.badge ? <span className="mx-nav-badge">{n.badge > 99 ? '99+' : n.badge}</span> : null}
                </a>
              ))}
            </div>
          ))}
        </nav>
        <main className="mx-main">{children}</main>
      </div>
    </div>
  );
}

/** 顶部提醒条。 */
export function Banner({ tone = 'warning', children, action }: { tone?: 'warning' | 'danger' | 'primary'; children: ReactNode; action?: ReactNode }) {
  return <div className={`mx-banner mx-tone-${tone}`} role="alert"><span>{children}</span>{action}</div>;
}
