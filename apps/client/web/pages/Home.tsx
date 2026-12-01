import { useEffect, useState } from 'react';
import { EmptyState, Link, useT, type ReadEntry } from '@matriarch/shared/ui';
import { qs } from '../api';
import { useLocal } from '../app';

interface MyStats { reminded: number; avoided: number; missed: number }
interface InboxItem { id: string; kind: string; payload: any; createdAt: string }

/** 首页：我的 Agent 本周被提醒/复用/漏召回、最近被召回的记忆、待处理消息。 */
export function Home() {
  const s = useLocal();
  const t = useT();
  const [stats, setStats] = useState<MyStats | null>(null);
  const [recent, setRecent] = useState<{ id: string; title: string; reason?: string; at: string }[] | null>(null);
  const [inbox, setInbox] = useState<InboxItem[]>([]);

  useEffect(() => {
    s.client.local.get<{ items: InboxItem[] }>('/inbox').then((r) => setInbox(r.items)).catch(() => {});
    if (s.offline || !s.projectId) { setRecent([]); return; }
    s.client.server.get<MyStats>(`/stats${qs({ project: s.projectId, mine: 1 })}`).then(setStats).catch(() => {});
    const member = s.ownedAgents[0]?.id ?? s.me?.id;
    s.client.server.get<{ reads: ReadEntry[]; titles: Record<string, string> }>(`/reads${qs({ member })}`).then((r) => {
      const seen = new Set<string>();
      const out: { id: string; title: string; reason?: string; at: string }[] = [];
      for (const e of [...r.reads].sort((a, b) => b.at.localeCompare(a.at))) {
        if (e.kind !== 'inject' && e.kind !== 'get') continue;
        for (const id of e.memoryIds) {
          if (seen.has(id) || !r.titles[id]) continue;
          seen.add(id);
          out.push({ id, title: r.titles[id]!, reason: e.reason, at: e.at });
        }
      }
      setRecent(out.slice(0, 8));
    }).catch(() => setRecent([]));
  }, []);

  const tile = (label: string, value: number | undefined, hint: string, tone: string) => (
    <div className={`mx-tile mx-tone-${tone}`}>
      <span className="mx-tile-label">{label}</span>
      <b className="mx-tile-value">{value ?? '–'}</b>
      <span className="mx-tile-hint">{hint}</span>
    </div>
  );
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('home.myAgent')}</h1><span className="mx-badge">{t('home.thisWeek')}</span></div>
      <div className="mx-tiles">
        {tile(t('home.reminded'), stats?.reminded, t('home.remindedHint'), 'primary')}
        {tile(t('home.avoidedMine'), stats?.avoided, t('home.avoidedMineHint'), 'success')}
        {tile(t('home.missedMine'), stats?.missed, '', 'warning')}
      </div>
      <div className="mx-home-grid">
        <section className="mx-panel">
          <h3 className="mx-panel-title">{t('home.recentRecalled')}</h3>
          {recent === null ? <p className="mx-muted">{t('common.loading')}</p> : recent.length === 0 ? <EmptyState title={t('home.noRecent')} /> : (
            <ul className="mx-recent">
              {recent.map((r) => (
                <li key={r.id}>
                  <Link to={`/project?id=${r.id}`}>{r.title}</Link>
                  {r.reason && <span className="mx-muted">{r.reason}</span>}
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="mx-panel mx-kpi">
          <h3 className="mx-panel-title">{t('home.messages')}</h3>
          {inbox.length === 0 ? <p className="mx-muted">{t('home.noMessages')}</p> : (
            <>
              <div className="mx-kpi-value">{inbox.length}</div>
              <Link to="/inbox" className="mx-btn mx-btn-primary mx-btn-sm">{t('home.openInbox')}</Link>
            </>
          )}
        </section>
      </div>
    </>
  );
}
