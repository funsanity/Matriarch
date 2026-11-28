import { useEffect, useState, type FormEvent } from 'react';
import type { RecallEntry } from '@matriarch/shared/types';
import { useRoute, useT } from '@matriarch/shared/ui';
import { errorText, qs } from '../api';
import { useLocal } from '../app';
import { MemoryBrowser } from './MemoryView';

interface Hit { entry: RecallEntry; score: number; reason: string; favorite: boolean }

/** 检索：和 Agent 用同一套召回，结果附"为什么给我这条"。 */
export function Search() {
  const s = useLocal();
  const t = useT();
  const { query, navigate } = useRoute();
  const q = query.get('q') ?? '';
  const [text, setText] = useState(q);
  const [hits, setHits] = useState<Hit[] | null>(q ? null : []);
  useEffect(() => {
    if (!q || !s.projectId) { setHits([]); return; }
    setHits(null);
    s.client.server.get<{ hits: Hit[] }>(`/search${qs({ project: s.projectId, q, limit: 30 })}`).then((r) => setHits(r.hits)).catch((e) => { s.notify(errorText(e), 'danger'); setHits([]); });
  }, [q]);
  const submit = (e: FormEvent) => { e.preventDefault(); navigate(`/search${qs({ q: text.trim() })}`); };
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('search.title')}</h1></div>
      <form className="mx-search-bar" role="search" onSubmit={submit}>
        <input className="mx-input mx-input-lg" aria-label={t('search.title')} placeholder={t('search.placeholder')} value={text} onChange={(e) => setText(e.target.value)} autoFocus />
        <button type="submit" className="mx-btn mx-btn-primary">{t('common.search')}</button>
      </form>
      {q && (
        <MemoryBrowser
          items={hits && hits.map((h) => ({ ...h.entry, reason: h.reason, favorite: h.favorite }))}
          selected={query.get('id')}
          onSelect={(id) => navigate(`/search${qs({ q, id })}`)}
          empty={t('search.none')}
        />
      )}
    </>
  );
}
