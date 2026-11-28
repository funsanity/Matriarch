import { useEffect, useState } from 'react';
import type { AiRole } from '@matriarch/shared/types';
import { Badge, EmptyState, StatTiles, useT } from '@matriarch/shared/ui';
import { qs } from '../api';
import { errorText, useSession } from '../app';
import { Link } from '../router';

interface Stats { avoided: number; missed: number; created: number; netChange: number; topUseful: { id: string; title: string; avoided: number }[]; pendingEvents: number; aiPaused: boolean }

const ROLES: AiRole[] = ['reviewer', 'type-policy', 'curator'];

/** 各 AI 角色是否被抽查护栏暂停；恢复只能由人类执行。 */
function RoleStatus() {
  const s = useSession();
  const t = useT();
  const [paused, setPaused] = useState<Record<AiRole, boolean> | null>(null);
  const [spots, setSpots] = useState<number | null>(null);
  const human = s.me.kind === 'human';
  useEffect(() => {
    s.api.get<{ settings: { aiRolePaused?: Record<AiRole, boolean> } }>('/settings').then((r) => setPaused(r.settings.aiRolePaused ?? null)).catch(() => setPaused(null));
    if (human) s.api.get<{ spotChecks: unknown[] }>('/spot-checks?status=pending').then((r) => setSpots(r.spotChecks.length)).catch(() => setSpots(null));
  }, []);
  const unpause = async (role: AiRole) => {
    try {
      const r = await s.api.post<{ aiRolePaused: Record<AiRole, boolean> }>(`/ai/roles/${role}/unpause`);
      setPaused(r.aiRolePaused);
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  return (
    <>
      {paused && (
        <ul className="mx-list mx-role-list">
          {ROLES.map((role) => {
            const name = t(`ai.role.${role}`);
            return (
              <li key={role}>
                <Badge tone={paused[role] ? 'danger' : 'success'}>{paused[role] ? t('home.role.paused', { role: name }) : t('home.role.running', { role: name })}</Badge>
                {paused[role] && (human && s.can('ai.unpause')
                  ? <button type="button" className="mx-btn mx-btn-sm" onClick={() => unpause(role)}>{t('home.role.unpause', { role: name })}</button>
                  : <span className="mx-muted">{t('home.role.humanOnly')}</span>)}
              </li>
            );
          })}
        </ul>
      )}
      {spots !== null && spots > 0 && (
        <p className="mx-role-spots"><span>{t('home.spotPending', { n: spots })}</span> <Link to="/spot-checks" className="mx-btn mx-btn-primary mx-btn-sm">{t('home.goSpot')}</Link></p>
      )}
    </>
  );
}

/** 首页：本周价值数字、最有用记忆、待处理数、AI 状态。 */
export function Home() {
  const s = useSession();
  const t = useT();
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    setStats(null);
    s.api.get<Stats>(`/stats${qs({ project: s.projectId })}`).then(setStats).catch((e) => setError(errorText(e)));
  }, [s.projectId]);
  if (error) return <EmptyState title={t('common.error')} hint={error} />;
  if (!stats) return <p className="mx-muted">{t('common.loading')}</p>;
  const max = Math.max(1, ...stats.topUseful.map((x) => x.avoided));
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('home.title')}</h1><span className="mx-badge">{t('home.thisWeek')}</span></div>
      <StatTiles avoided={stats.avoided} missed={stats.missed} added={stats.created} netReduced={-stats.netChange} />
      <div className="mx-home-grid">
        <section className="mx-panel">
          <h3 className="mx-panel-title">{t('home.topUseful')}<span className="mx-muted">{t('home.topUsefulHint')}</span></h3>
          {stats.topUseful.length === 0 ? <EmptyState title={t('home.noTop')} /> : (
            <ol className="mx-bars">
              {stats.topUseful.map((m, i) => (
                <li key={m.id}>
                  <span className="mx-bars-rank">{i + 1}</span>
                  <Link to={`/memories?id=${m.id}`} className="mx-bars-title">{m.title}</Link>
                  <span className="mx-bars-track"><span className="mx-bars-fill" style={{ width: `${(m.avoided / max) * 100}%` }} /></span>
                  <span className="mx-bars-value">{t('home.avoidedTimes', { n: m.avoided })}</span>
                </li>
              ))}
            </ol>
          )}
        </section>
        <div className="mx-home-side">
          <section className="mx-panel mx-kpi">
            <h3 className="mx-panel-title">{t('home.pending')}</h3>
            <div className="mx-kpi-value">{stats.pendingEvents}<span>{t('home.pendingUnit')}</span></div>
            {stats.pendingEvents > 0 && s.can('event.resolve', s.projectId) && <Link to="/events" className="mx-btn mx-btn-primary mx-btn-sm">{t('home.goEvents')}</Link>}
          </section>
          <section className="mx-panel mx-kpi">
            <h3 className="mx-panel-title">{t('home.aiStatus')}</h3>
            <div className={`mx-ai-state${s.aiPaused ? ' is-paused' : ''}`}><span className={`mx-dot${s.aiPaused ? '' : ' mx-dot-live'}`} />{s.aiPaused ? t('banner.aiPaused') : t('ai.running')}</div>
            <RoleStatus />
          </section>
        </div>
      </div>
    </>
  );
}
