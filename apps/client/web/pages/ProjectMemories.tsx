import { useEffect, useState } from 'react';
import type { Memory } from '@matriarch/shared/types';
import { Chips, useRoute, useT } from '@matriarch/shared/ui';
import { errorText, qs } from '../api';
import { useLocal } from '../app';
import { MemoryBrowser } from './MemoryView';

/** 项目记忆：类型筛选 + 最新/最多赞排序；人类可点赞，Agent 档案不显示点赞。 */
export function ProjectMemories() {
  const s = useLocal();
  const t = useT();
  const { query, navigate } = useRoute();
  const [typeId, setTypeId] = useState('');
  const [sort, setSort] = useState<'recent' | 'likes'>('recent');
  const [list, setList] = useState<(Memory & { likes?: number })[] | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!s.projectId) { setList([]); return; }
    s.client.server.get<{ memories: (Memory & { likes?: number })[] }>(`/memories${qs({ project: s.projectId, includePublic: '1', status: 'active', type: typeId, limit: 200 })}`)
      .then((r) => setList(r.memories)).catch((e) => { s.notify(errorText(e), 'danger'); setList([]); });
  }, [typeId, reload]);

  const items = list && [...list].sort((a, b) => (sort === 'likes' ? (b.likes ?? 0) - (a.likes ?? 0) : b.updatedAt.localeCompare(a.updatedAt)));
  return (
    <>
      <div className="mx-page-head">
        <h1 className="mx-page-title">{t('pm.title')}</h1>
        <span className="mx-badge">{t('pm.includePublic')}</span>
        <span className="mx-spacer" />
        {items && <span className="mx-muted">{t('mem.count', { n: items.length })}</span>}
      </div>
      <div className="mx-panel mx-filters">
        <Chips label={t('cap.type')} value={typeId} onChange={(v) => setTypeId(v as string)} options={[{ value: '', label: t('common.all') }, ...s.types.filter((x) => !x.personal).map((x) => ({ value: x.id, label: x.name }))]} />
        <Chips value={sort} onChange={(v) => setSort(v as 'recent' | 'likes')} options={[{ value: 'recent', label: t('pm.sortRecent') }, { value: 'likes', label: t('pm.sortLikes') }]} />
      </div>
      <MemoryBrowser items={items} selected={query.get('id')} onSelect={(id) => navigate(`/project?id=${id}`)} onChanged={() => setReload((n) => n + 1)} />
    </>
  );
}
