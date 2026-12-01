import type { Database } from 'bun:sqlite';
import type { Id, Memory, SearchTier } from '@matriarch/shared/types';
import type { Embedder } from './embed';
import { hybridSearch, hybridWithVector, rank, rrfFuse, RRF_K, type HybridResult, type SearchHit, type SearchQuery } from './search';
import { splitQuery } from './split';

const MAX_SUBQUERIES = 8;
const SUB_LIMIT = 20;

export interface MultiDeps {
  embedder: Embedder | null | undefined;
  tier: SearchTier;
  rerank?: (query: string, hits: SearchHit[]) => Promise<SearchHit[]>;
}

/**
 * 多查询混合检索：tier ≠ off 时先确定性拆分；所有子查询向量一次批量编码，
 * 各取前 20，RRF 融合后再按质量 / 收藏 / 层次系数重排；similarity 取各子查询最大值。
 */
export async function searchMany(db: Database, base: Omit<SearchQuery, 'text'>, queries: string[], deps: MultiDeps): Promise<HybridResult> {
  const limit = base.limit ?? 10;
  const originals = queries.map((t) => t.trim()).filter(Boolean);
  const derived = deps.tier !== 'off' ? originals.flatMap(splitQuery) : [];
  const texts = [...new Set([...originals, ...derived])].slice(0, MAX_SUBQUERIES);
  const finish = async (r: HybridResult): Promise<HybridResult> => {
    if (!deps.rerank) return r;
    if (r.hits.length === 0) return r;
    return { ...r, hits: (await deps.rerank(queries[0] ?? texts[0] ?? '', r.hits)).slice(0, limit) };
  };
  const pool = deps.rerank ? Math.max(limit, SUB_LIMIT) : limit;
  if (texts.length <= 1) return finish(await hybridSearch(db, { ...base, text: texts[0] ?? '', limit: pool }, deps.embedder));

  let vectors: (ArrayLike<number> | null)[] = texts.map(() => null);
  if (deps.embedder) {
    try {
      const vs = await deps.embedder.embed(texts, 'query');
      vectors = texts.map((_, i) => (vs[i] && vs[i]!.length === deps.embedder!.dim ? vs[i]! : null));
    } catch (err) {
      console.warn(`[embed] 批量向量编码失败，退回关键词：${(err as Error)?.message ?? err}`);
    }
  }
  const subs = texts.map((text, i) => hybridWithVector(db, { ...base, text, limit: SUB_LIMIT }, vectors[i] ?? null, deps.embedder));
  const lists = subs.map((r) => r.hits.map((h) => h.entry.id));
  const info = new Map<Id, { reasons: string[]; similarity?: number }>();
  for (const r of subs) {
    for (const h of r.hits) {
      const e = info.get(h.entry.id) ?? { reasons: [] };
      if (h.reason && !e.reasons.includes(h.reason)) e.reasons.push(h.reason);
      if (h.similarity !== undefined) e.similarity = Math.max(e.similarity ?? 0, h.similarity);
      info.set(h.entry.id, e);
    }
  }
  const maxFused = lists.length / (RRF_K + 1);
  const scored = new Map<Id, { rel: number; reason: (m: Memory) => string; similarity?: number }>();
  for (const [id, f] of rrfFuse(lists)) {
    const e = info.get(id)!;
    scored.set(id, { rel: f / maxFused, reason: () => e.reasons.join('；'), ...(e.similarity !== undefined ? { similarity: e.similarity } : {}) });
  }
  const hits = rank(db, { ...base, text: texts[0]!, limit: pool }, scored);
  return finish({ hits, mode: subs.some((r) => r.mode === 'hybrid') ? 'hybrid' : 'keyword' });
}
