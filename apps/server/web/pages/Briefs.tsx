import { useEffect, useState } from 'react';
import type { WeeklyBrief } from '@matriarch/shared/types';
import { EmptyState, StatTiles, useT } from '@matriarch/shared/ui';
import { errorText, useSession } from '../app';
import { fmtTime } from '../proposals';
import { useRoute } from '../router';

interface BriefStats { avoided?: number; missed?: number; created?: number; netChange?: number; netReduction?: number }

/** 每周简报：左侧按周列出，右侧显示统计与正文。 */
export function Briefs() {
  const s = useSession();
  const t = useT();
  const [list, setList] = useState<WeeklyBrief[] | null>(null);
  const [current, setCurrent] = useState<WeeklyBrief | null>(null);
  const { path } = useRoute();
  // 通知深链 /briefs/<id> 直接打开该期；否则打开最新一期。列表里的正文是截断摘要，详情另取完整正文。
  const linked = decodeURIComponent(path.match(/^\/briefs\/([^/?#]+)/)?.[1] ?? '');
  useEffect(() => {
    s.api.get<{ briefs: WeeklyBrief[] }>('/briefs').then((r) => {
      setList(r.briefs);
      const first = linked || r.briefs[0]?.id;
      if (first) void open(first);
    }).catch((e) => { s.notify(errorText(e), 'danger'); setList([]); });
  }, [linked]);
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
                {typeof st.avoided === 'number' && <StatTiles avoided={st.avoided} missed={st.missed ?? 0} added={st.created ?? 0} netReduced={st.netReduction ?? -(st.netChange ?? 0)} />}
                <p className="mx-pre">{current.text}</p>
              </article>
            )}
          </div>
        </div>
      )}
    </>
  );
}
