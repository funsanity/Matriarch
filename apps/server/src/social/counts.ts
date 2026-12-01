import type { Database } from 'bun:sqlite';
import type { Id, Member } from '@matriarch/shared/types';
import { favoriteOwners, isPushing } from './favorites';

/** 记忆及其合并来源（递归）的 ID 集合。 */
export function lineageIds(db: Database, memoryId: Id): Id[] {
  const rows = db.query(
    `with recursive anc(id) as (select ? union select l.from_id from memory_lineage l join anc on l.to_id = anc.id)
     select id from anc`,
  ).all(memoryId) as { id: Id }[];
  return rows.map((r) => r.id);
}

/** 累计点赞数（含合并继承，同一人只计一次）。 */
export function likesTotal(db: Database, memoryId: Id): number {
  const ids = lineageIds(db, memoryId);
  const r = db.query(
    `select count(distinct member_id) n from likes where active = 1 and memory_id in (${ids.map(() => '?').join(',')})`,
  ).get(...ids) as { n: number };
  return r.n;
}

export function feedbackCounts(db: Database, memoryId: Id): { useful: number; wrong: number; useless: number } {
  const rows = db.query('select value, count(*) n from feedback where memory_id = ? group by value').all(memoryId) as any[];
  const get = (v: string) => rows.find((r) => r.value === v)?.n ?? 0;
  return { useful: get('useful'), wrong: get('wrong'), useless: get('useless') };
}

/** 成员的有效收藏（自己 + 关联方的行）：all = 全部收藏；pushing = 其中推送中的（任一行长期或未过期）。 */
export function favoriteIdsFor(db: Database, member: Member, now: Date = new Date()): { all: Set<Id>; pushing: Set<Id> } {
  const owners = favoriteOwners(db, member);
  const rows = db.query(`select memory_id, push_until from favorites where member_id in (${owners.map(() => '?').join(',')})`).all(...owners) as any[];
  const all = new Set<Id>();
  const pushing = new Set<Id>();
  for (const r of rows) {
    all.add(r.memory_id);
    if (isPushing(r.push_until ?? null, now)) pushing.add(r.memory_id);
  }
  return { all, pushing };
}
