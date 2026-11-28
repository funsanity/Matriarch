import { useEffect, useState } from 'react';
import type { WeeklyBrief } from '@matriarch/shared/types';
import { EmptyState, StatTiles, useT } from '@matriarch/shared/ui';
import { errorText, useSession } from '../app';
import { fmtTime } from '../proposals';

interface BriefStats { avoided?: number; missed?: number; created?: number; netChange?: number }

/** 每周简报：左侧按周列出，右侧显示统计与正文。 */
export function Briefs() {
  const s = useSession();
  const t = useT();
  const [list, setList] = useState<WeeklyBrief[] | null>(null);
  const [current, setCurrent] = useState<WeeklyBrief | null>(null);
  useEffect(() => {
    s.api.get<{ briefs: WeeklyBrief[] }>('/briefs').then((r) => { setList(r.briefs); setCurrent(r.briefs[0] ?? null); })
      .catch((e) => { s.notify(errorText(e), 'danger'); setList([]); });
  }, []);
  const open = async (id: string) => {
    try {
      const r = await s.api.get<{ brief: WeeklyBrief }>(`/briefs/${id}`);
      setCurrent(r.brief);
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  if (list === null) return <p className="mx-muted">{t('common.loading')}</p>;
  const st = (current?.stats ?? {}) as BriefStats;
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('brief.title')}</h1></div>
      {list.length === 0 ? <EmptyState title={t('brief.empty')} /> : (
        <div className="mx-grid-2">
          <div className="mx-list-col">
            {list.map((b) => (
              <button key={b.id} type="button" className={`mx-card${current?.id === b.id ? ' is-selected' : ''}`} aria-current={current?.id === b.id || undefined} onClick={() => open(b.id)}>
                <div className="mx-card-head"><h4 className="mx-card-title">{b.week}</h4></div>
                <p className="mx-card-summary">{t('brief.generatedAt', { at: fmtTime(b.createdAt) })}</p>
              </button>
            ))}
          </div>
          <div className="mx-detail-col">
            {!current ? <div className="mx-panel"><EmptyState title={t('brief.select')} /></div> : (
              <article className="mx-panel mx-brief">
                <div className="mx-page-head"><h2 className="mx-detail-title">{current.week}</h2><span className="mx-spacer" /><span className="mx-muted">{t('brief.generatedAt', { at: fmtTime(current.createdAt) })}</span></div>
                {typeof st.avoided === 'number' && <StatTiles avoided={st.avoided} missed={st.missed ?? 0} added={st.created ?? 0} netReduced={-(st.netChange ?? 0)} />}
                <p className="mx-pre">{current.text}</p>
              </article>
            )}
          </div>
        </div>
      )}
    </>
  );
}
