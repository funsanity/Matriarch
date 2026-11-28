import type { Database } from 'bun:sqlite';
import type { Id } from '@matriarch/shared/types';
import { publicProjectId } from '../catalog/projects';
import { likesSince } from './likes';

export interface RankingQuery {
  scope: 'project' | 'public' | 'all';
  projectId?: Id;
  by: 'likes' | 'useful' | 'avoided' | 'reads';
  range: 'week' | 'month' | 'all';
  limit?: number;
}

export interface RankingItem {
  id: Id;
  projectId: Id;
  title: string;
  value: number;
}

const DAY = 86400_000;

export function sinceFor(range: RankingQuery['range'], now: Date): string | null {
  if (range === 'all') return null;
  return new Date(now.getTime() - (range === 'week' ? 7 : 30) * DAY).toISOString();
}

function countJsonIds(db: Database, sql: string, args: (string | number)[]): Map<Id, number> {
  const rows = db.query(sql).all(...args) as { id: Id; n: number }[];
  return new Map(rows.map((r) => [r.id, r.n]));
}

/** 排行：只含已生效记忆，值为 0 的不出现。 */
export function ranking(db: Database, q: RankingQuery, now: Date = new Date()): RankingItem[] {
  const where = ["status = 'active'"];
  const args: string[] = [];
  if (q.scope === 'project') {
    where.push('project_id = ?');
    args.push(q.projectId ?? '');
  } else if (q.scope === 'public') {
    where.push('project_id = ?');
    args.push(publicProjectId(db));
  }
  const rows = db.query(`select id, project_id, title, reads_total, useful_total, avoided_total from memories where ${where.join(' and ')}`).all(...args) as any[];
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id as Id);
  const since = sinceFor(q.range, now);
  let values: Map<Id, number>;
  if (q.by === 'likes') {
    values = likesSince(db, ids, since);
  } else if (q.by === 'useful') {
    values = since
      ? countJsonIds(db, "select memory_id id, count(*) n from feedback where value = 'useful' and created_at >= ? group by memory_id", [since])
      : new Map(rows.map((r) => [r.id, r.useful_total]));
  } else if (q.by === 'avoided') {
    values = since
      ? countJsonIds(db, "select j.value id, count(*) n from session_reports s, json_each(s.verdict, '$.avoided') j where s.created_at >= ? group by j.value", [since])
      : new Map(rows.map((r) => [r.id, r.avoided_total]));
  } else {
    const recent = countJsonIds(
      db,
      `select j.value id, count(*) n from read_logs r, json_each(r.memory_ids) j where r.kind = 'get' ${since ? 'and r.at >= ?' : ''} group by j.value`,
      since ? [since] : [],
    );
    values = since ? recent : new Map(rows.map((r) => [r.id, (r.reads_total ?? 0) + (recent.get(r.id) ?? 0)]));
  }
  return rows
    .map((r) => ({ id: r.id, projectId: r.project_id, title: r.title, value: values.get(r.id) ?? 0 }))
    .filter((i) => i.value > 0)
    .sort((a, b) => b.value - a.value || a.title.localeCompare(b.title))
    .slice(0, q.limit ?? 20);
}
