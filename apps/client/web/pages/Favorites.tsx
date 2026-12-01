import { useEffect, useState } from 'react';
import type { RecallEntry } from '@matriarch/shared/types';
import { useRoute, useT } from '@matriarch/shared/ui';
import { errorText, qs } from '../api';
import { useLocal } from '../app';
import { MemoryBrowser } from './MemoryView';

/** 我的收藏：Agent 开始任务时优先提供。 */
export function Favorites() {
  const s = useLocal();
  const t = useT();
  const { query, navigate } = useRoute();
  /** 新服务端带 pushUntil / pushing（列表显示推送状态徽标）；旧服务端没有，只显示收藏星标。 */
  const [list, setList] = useState<(RecallEntry & { pushUntil?: string | null; pushing?: boolean })[] | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!s.projectId) { setList([]); return; }
    s.client.server.get<{ entries: (RecallEntry & { pushUntil?: string | null; pushing?: boolean })[] }>(`/favorites${qs({ project: s.projectId, limit: 100 })}`).then((r) => setList(r.entries)).catch((e) => { s.notify(errorText(e), 'danger'); setList([]); });
  }, [reload]);
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('fav.title')}</h1></div>
      <MemoryBrowser items={list && list.map((e) => ({ ...e, favorite: true }))} selected={query.get('id')} onSelect={(id) => navigate(`/favorites?id=${id}`)} empty={t('fav.empty')} onChanged={() => setReload((n) => n + 1)} />
    </>
  );
}
