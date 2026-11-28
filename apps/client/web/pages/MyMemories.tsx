import { useEffect, useState } from 'react';
import type { Memory } from '@matriarch/shared/types';
import { useRoute, useT } from '@matriarch/shared/ui';
import { errorText, qs } from '../api';
import { useLocal } from '../app';
import { MemoryBrowser } from './MemoryView';

/** 我的记忆：我（含我的 Agent）创建的生效中与待批准记忆。 */
export function MyMemories() {
  const s = useLocal();
  const t = useT();
  const { query, navigate } = useRoute();
  const [list, setList] = useState<Memory[] | null>(null);
  useEffect(() => {
    if (!s.me || !s.projectId) { setList([]); return; }
    const authors = [s.me.id, ...s.ownedAgents.map((a) => a.id)];
    Promise.all(['active', 'pending'].flatMap((status) => authors.map((author) => s.client.server.get<{ memories: Memory[] }>(`/memories${qs({ project: s.projectId, author, status, limit: 200 })}`).then((r) => r.memories))))
      .then((xs) => setList(xs.flat().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))))
      .catch((e) => { s.notify(errorText(e), 'danger'); setList([]); });
  }, []);
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('mine.title')}</h1></div>
      <MemoryBrowser items={list} selected={query.get('id')} onSelect={(id) => navigate(`/mine?id=${id}`)} />
    </>
  );
}
