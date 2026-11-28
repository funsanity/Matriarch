import { useEffect, useState } from 'react';
import { Chips, DataTable, useT } from '@matriarch/shared/ui';
import { qs } from '../api';
import { errorText, useSession } from '../app';
import { Link } from '../router';

type By = 'likes' | 'useful' | 'avoided' | 'reads';
type Range = 'week' | 'month' | 'all';
type Scope = 'project' | 'public' | 'all';
interface Item { id: string; projectId: string; title: string; value: number }

/** 排行：by / range / scope 三个切换。 */
export function Ranking() {
  const s = useSession();
  const t = useT();
  const [by, setBy] = useState<By>('likes');
  const [range, setRange] = useState<Range>('week');
  const [scope, setScope] = useState<Scope>('project');
  const [items, setItems] = useState<Item[] | null>(null);
  useEffect(() => {
    setItems(null);
    s.api.get<{ items: Item[] }>(`/ranking${qs({ scope, project: scope === 'project' ? s.projectId : undefined, by, range })}`)
      .then((r) => setItems(r.items)).catch((e) => { s.notify(errorText(e), 'danger'); setItems([]); });
  }, [by, range, scope, s.projectId]);
  const projectName = (id: string) => s.projects.find((p) => p.id === id)?.name ?? '';
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('rank.title')}</h1></div>
      <div className="mx-panel mx-filters">
        <Chips label={t('rank.by')} value={by} onChange={(v) => setBy(v as By)} options={(['likes', 'useful', 'avoided', 'reads'] as By[]).map((x) => ({ value: x, label: t(`rank.by.${x}`) }))} />
        <Chips label={t('rank.range')} value={range} onChange={(v) => setRange(v as Range)} options={(['week', 'month', 'all'] as Range[]).map((x) => ({ value: x, label: t(`rank.range.${x}`) }))} />
        <Chips label={t('rank.scope')} value={scope} onChange={(v) => setScope(v as Scope)} options={(['project', 'public', 'all'] as Scope[]).map((x) => ({ value: x, label: t(`rank.scope.${x}`) }))} />
      </div>
      {items === null ? <p className="mx-muted">{t('common.loading')}</p> : (
        <DataTable<Item & { rank: number }>
          rows={items.map((x, i) => ({ ...x, rank: i + 1 }))}
          rowKey={(r) => r.id}
          columns={[
            { key: 'rank', header: t('rank.rank'), width: '72px', render: (r) => <span className={`mx-rank mx-rank-${r.rank <= 3 ? r.rank : 'n'}`}>{r.rank}</span> },
            { key: 'title', header: t('rank.memory'), render: (r) => <><Link to={`/memories?id=${r.id}`}>{r.title}</Link>{scope !== 'project' && <span className="mx-muted"> · {projectName(r.projectId)}</span>}</> },
            { key: 'value', header: t(`rank.by.${by}`), align: 'right', render: (r) => <b className="mx-num">{r.value}</b> },
          ]}
        />
      )}
    </>
  );
}
