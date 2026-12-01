import type { Database } from 'bun:sqlite';
import type { Id, Member, Memory, RecallEntry } from '@matriarch/shared/types';
import { publicProjectId } from '../catalog/projects';
import { memoryFromRow } from '../memories/store';
import { favoriteIdsFor } from '../social/counts';
import type { Embedder } from './embed';
import { layerFactor, toRecallEntry } from './ranking';
import { vectorSearch } from './vectors';

export interface SearchQuery {
  member: Member;
  projectId: Id;
  text: string;
  typeIds?: Id[];
  languageIds?: Id[];
  limit?: number;
}
export interface SearchHit { entry: RecallEntry; score: number; reason: string; favorite: boolean; pushing: boolean; similarity?: number }

export const FAVORITE_FACTOR = 1.3;
/** 本项目条目相对公共库的小幅加权。 */
export const PROJECT_FACTOR = 1.1;

function terms(text: string): string[] {
  return text.split(/\s+/).map((t) => t.replace(/["*()^:]/g, '').trim()).filter((t) => t.length > 0);
}

/** 每次查询参与匹配的词数上限（去重后取前 N 个）：长提示词里的大量短词每个都是一次全表 LIKE 扫描。 */
export const MAX_LONG_TERMS = 32;
export const MAX_SHORT_TERMS = 16;

/** 返回 memoryId → 相关度（0–1]。≥3 字符的词走 FTS5 trigram（前 MAX_LONG_TERMS 个），较短的词走 LIKE（前 MAX_SHORT_TERMS 个）。 */
function relevance(db: Database, projectIds: Id[], text: string): Map<Id, number> {
  const rel = new Map<Id, number>();
  const ts = [...new Set(terms(text))];
  const inProjects = `m.project_id in (${projectIds.map(() => '?').join(',')}) and m.status = 'active'`;
  const longTerms = ts.filter((t) => [...t].length >= 3).slice(0, MAX_LONG_TERMS);
  const shortTerms = ts.filter((t) => [...t].length < 3).slice(0, MAX_SHORT_TERMS);

  if (longTerms.length > 0) {
    const q = longTerms.map((t) => `"${t}"`).join(' OR ');
    const rows = db.query(
      `select f.memory_id id, bm25(memory_fts, 0, 5.0, 3.0, 1.0, 2.0) rank from memory_fts f
       join memories m on m.id = f.memory_id where memory_fts match ? and ${inProjects}`,
    ).all(q, ...projectIds) as { id: Id; rank: number }[];
    const best = Math.max(...rows.map((r) => -r.rank), 1e-9);
    for (const r of rows) rel.set(r.id, Math.max(rel.get(r.id) ?? 0, Math.max(-r.rank, 1e-9) / best));
  }
  for (const t of shortTerms) {
    const like = `%${t.replace(/[%_]/g, '')}%`;
    const rows = db.query(
      `select m.id, (m.title like ?) t, (m.summary like ?) s, (m.triggers like ? or m.tags like ?) k from memories m where ${inProjects}`,
    ).all(like, like, like, like, ...projectIds) as { id: Id; t: number; s: number; k: number }[];
    for (const r of rows) {
      const score = r.t ? 1 : r.s ? 0.7 : r.k ? 0.5 : 0;
      if (score > 0) rel.set(r.id, Math.max(rel.get(r.id) ?? 0, score));
    }
  }
  return rel;
}

function reasonFor(text: string, title: string, summary: string, keywords: string[]): string {
  const hay = `${title}\n${summary}\n${keywords.join(' ')}`.toLowerCase();
  const hit = terms(text).find((t) => hay.includes(t.toLowerCase()));
  return `关键词：${hit ?? terms(text)[0] ?? ''}`;
}

function scopeOf(db: Database, q: SearchQuery): Id[] {
  return [...new Set([q.projectId, publicProjectId(db)])];
}

/** 对候选打分（相关度 × 质量 × 收藏 × 层次），应用类型 / 语言过滤，排序截断。 */
export function rank(db: Database, q: SearchQuery, scored: Map<Id, { rel: number; reason: (m: Memory) => string; similarity?: number }>): SearchHit[] {
  if (scored.size === 0) return [];
  const favs = favoriteIdsFor(db, q.member);
  const ids = [...scored.keys()];
  const rows = db.query(`select * from memories where id in (${ids.map(() => '?').join(',')})`).all(...ids) as any[];
  const hits: SearchHit[] = [];
  for (const row of rows) {
    const m = memoryFromRow(row);
    if (q.typeIds?.length && !q.typeIds.includes(m.typeId)) continue;
    if (q.languageIds?.length && !m.languageIds.some((l) => q.languageIds!.includes(l))) continue;
    const entry = toRecallEntry(db, m, row.avoided_total ?? 0);
    const favorite = favs.all.has(m.id);
    const pushing = favs.pushing.has(m.id);
    const s = scored.get(m.id)!;
    const score = s.rel * (1 + entry.quality) * (pushing ? FAVORITE_FACTOR : 1) * (m.projectId === q.projectId ? PROJECT_FACTOR : 1) * layerFactor(db, m);
    hits.push({ entry, score, favorite, pushing, reason: s.reason(m), ...(s.similarity !== undefined ? { similarity: s.similarity } : {}) });
  }
  hits.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
  return hits.slice(0, q.limit ?? 10);
}

/** 摘要检索（纯关键词）：范围 = 项目 + 公共知识库，只含已生效记忆。 */
export function search(db: Database, q: SearchQuery): SearchHit[] {
  const rel = relevance(db, scopeOf(db, q), q.text);
  const keywordReason = (m: Memory) => reasonFor(q.text, m.title, m.summary, m.triggers.keywords);
  return rank(db, q, new Map([...rel].map(([id, r]) => [id, { rel: r, reason: keywordReason }])));
}

export const RRF_K = 60;
const SIDE_LIMIT = 50;

/** Reciprocal Rank Fusion：score(d) = Σ 1 / (k + rank)，rank 从 1 起；按融合分降序。 */
export function rrfFuse(lists: Id[][], k = RRF_K): [Id, number][] {
  const fused = new Map<Id, number>();
  for (const list of lists) list.forEach((id, i) => fused.set(id, (fused.get(id) ?? 0) + 1 / (k + i + 1)));
  return [...fused].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export type SearchMode = 'hybrid' | 'keyword';
export interface HybridResult { hits: SearchHit[]; mode: SearchMode }

/**
 * 混合检索：关键词与向量各取前 50，RRF（k = 60）融合后再乘质量 / 收藏 / 层次系数。
 * 没有 embedder、查询向量失败或维度不符、可见范围内没有当前模型的向量时，退回纯关键词（mode = keyword），永不报错。
 */
export async function hybridSearch(db: Database, q: SearchQuery, embedder: Embedder | null | undefined): Promise<HybridResult> {
  if (!embedder || terms(q.text).length === 0) return { hits: search(db, q), mode: 'keyword' };
  let qv: Float32Array;
  try {
    [qv] = (await embedder.embed([q.text], 'query')) as [Float32Array];
    if (!qv || qv.length !== embedder.dim) throw new Error(`查询向量维度 ${qv?.length} 与模型声明 ${embedder.dim} 不符`);
  } catch (err) {
    console.warn(`[embed] 向量检索失败，退回关键词：${(err as Error)?.message ?? err}`);
    return { hits: search(db, q), mode: 'keyword' };
  }
  return hybridWithVector(db, q, qv, embedder);
}

/** 单查询混合检索，查询向量由调用方预先（批量）算好；qv 为 null 时退回纯关键词。 */
export function hybridWithVector(db: Database, q: SearchQuery, qv: ArrayLike<number> | null, embedder: Embedder | null | undefined): HybridResult {
  const keyword = (): HybridResult => ({ hits: search(db, q), mode: 'keyword' });
  if (!embedder || !qv || terms(q.text).length === 0) return keyword();
  const projectIds = scopeOf(db, q);
  let vec: { ranked: { id: Id; similarity: number }[]; count: number };
  try {
    vec = vectorSearch(db, embedder, projectIds, qv as Float32Array, SIDE_LIMIT);
  } catch (err) {
    console.warn(`[embed] 向量检索失败，退回关键词：${(err as Error)?.message ?? err}`);
    return keyword();
  }
  if (vec.count === 0) return keyword();

  const rel = relevance(db, projectIds, q.text);
  const kwList = [...rel].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, SIDE_LIMIT).map(([id]) => id);
  const similarity = new Map(vec.ranked.map((r) => [r.id, r.similarity]));
  const kwSet = new Set(kwList);
  const maxFused = 2 / (RRF_K + 1); // 两路都排第一时的融合分，用于归一到 (0, 1]
  const scored = new Map<Id, { rel: number; reason: (m: Memory) => string; similarity?: number }>();
  for (const [id, f] of rrfFuse([kwList, vec.ranked.map((r) => r.id)])) {
    scored.set(id, {
      rel: f / maxFused,
      similarity: similarity.get(id),
      reason: (m) => {
        const parts: string[] = [];
        if (kwSet.has(id)) parts.push(reasonFor(q.text, m.title, m.summary, m.triggers.keywords));
        if (similarity.has(id)) parts.push(`语义：相似度 ${similarity.get(id)!.toFixed(2)}`);
        return parts.join('；');
      },
    });
  }
  return { hits: rank(db, q, scored), mode: 'hybrid' };
}
