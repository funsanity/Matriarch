import type { Database } from 'bun:sqlite';
import type { Id, Member, RecallEntry } from '@matriarch/shared/types';
import { publicProjectId } from '../catalog/projects';
import { memoryFromRow } from '../memories/store';
import { favoriteIdsFor } from '../social/counts';
import { layerFactor, toRecallEntry } from './ranking';

export interface SearchQuery {
  member: Member;
  projectId: Id;
  text: string;
  typeIds?: Id[];
  languageIds?: Id[];
  limit?: number;
}
export interface SearchHit { entry: RecallEntry; score: number; reason: string; favorite: boolean }

const FAVORITE_FACTOR = 1.3;

function terms(text: string): string[] {
  return text.split(/\s+/).map((t) => t.replace(/["*()^:]/g, '').trim()).filter((t) => t.length > 0);
}

/** 返回 memoryId → 相关度（0–1]。≥3 字符的词走 FTS5 trigram，较短的词走 LIKE。 */
function relevance(db: Database, projectIds: Id[], text: string): Map<Id, number> {
  const rel = new Map<Id, number>();
  const ts = terms(text);
  const inProjects = `m.project_id in (${projectIds.map(() => '?').join(',')}) and m.status = 'active'`;
  const longTerms = ts.filter((t) => [...t].length >= 3);
  const shortTerms = ts.filter((t) => [...t].length < 3);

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

/** 摘要检索：范围 = 项目 + 公共知识库，只含已生效记忆。 */
export function search(db: Database, q: SearchQuery): SearchHit[] {
  const projectIds = [...new Set([q.projectId, publicProjectId(db)])];
  const rel = relevance(db, projectIds, q.text);
  if (rel.size === 0) return [];
  const favs = favoriteIdsFor(db, q.member);
  const ids = [...rel.keys()];
  const rows = db.query(`select * from memories where id in (${ids.map(() => '?').join(',')})`).all(...ids) as any[];
  const hits: SearchHit[] = [];
  for (const row of rows) {
    const m = memoryFromRow(row);
    if (q.typeIds?.length && !q.typeIds.includes(m.typeId)) continue;
    if (q.languageIds?.length && !m.languageIds.some((l) => q.languageIds!.includes(l))) continue;
    const entry = toRecallEntry(db, m, row.avoided_total ?? 0);
    const favorite = favs.has(m.id);
    const score = rel.get(m.id)! * (1 + entry.quality) * (favorite ? FAVORITE_FACTOR : 1) * layerFactor(db, m);
    hits.push({ entry, score, favorite, reason: reasonFor(q.text, m.title, m.summary, m.triggers.keywords) });
  }
  hits.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
  return hits.slice(0, q.limit ?? 10);
}
