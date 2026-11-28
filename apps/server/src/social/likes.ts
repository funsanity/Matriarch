import type { Database } from 'bun:sqlite';
import { partyOf } from '@matriarch/shared/permissions';
import type { Id, Member } from '@matriarch/shared/types';
import { nextSeq } from '../db';
import { httpError } from '../http/errors';
import { getMember } from '../members/repo';
import { getMemory } from '../memories/store';
import { lineageIds } from './counts';

export interface LikeHistoryEntry {
  action: 'like' | 'unlike';
  at: string;
}

export interface LikeStats {
  total: number;
  inherited: number;
  likers: { id: Id; name: string; at: string }[];
}

/** 记忆被点赞/反馈等信号改变时推进 change_seq，让召回索引增量带上新质量分。 */
export function touch(db: Database, memoryId: Id): void {
  db.run('update memories set change_seq = ? where id = ?', [nextSeq(db, 'memories'), memoryId]);
}

function history(db: Database, memoryId: Id, memberId: Id): { active: number; history: LikeHistoryEntry[] } | null {
  const r = db.query('select active, history from likes where memory_id = ? and member_id = ?').get(memoryId, memberId) as { active: number; history: string } | null;
  return r ? { active: r.active, history: JSON.parse(r.history) } : null;
}

function assertCanLike(db: Database, member: Member, memoryId: Id): void {
  const m = getMemory(db, memoryId);
  if (!m) httpError(404, 'NOT_FOUND');
  const author = getMember(db, m.authorId);
  if (author && partyOf(author) === partyOf(member)) httpError(403, 'SAME_PARTY', '不能给自己（或自己的 Agent）的记忆点赞');
}

function write(db: Database, memoryId: Id, memberId: Id, active: boolean, entries: LikeHistoryEntry[]): void {
  db.run(
    'insert into likes(memory_id, member_id, active, history) values (?, ?, ?, ?) on conflict(memory_id, member_id) do update set active = excluded.active, history = excluded.history',
    [memoryId, memberId, active ? 1 : 0, JSON.stringify(entries)],
  );
}

/** 点赞（幂等：已点赞时不重复记历史）。权限 memory.like（仅人类）由路由检查。 */
export function like(db: Database, member: Member, memoryId: Id, now: Date = new Date()): void {
  assertCanLike(db, member, memoryId);
  const cur = history(db, memoryId, member.id);
  if (cur?.active) return;
  write(db, memoryId, member.id, true, [...(cur?.history ?? []), { action: 'like', at: now.toISOString() }]);
  touch(db, memoryId);
}

export function unlike(db: Database, member: Member, memoryId: Id, now: Date = new Date()): void {
  const cur = history(db, memoryId, member.id);
  if (!cur?.active) return;
  write(db, memoryId, member.id, false, [...cur.history, { action: 'unlike', at: now.toISOString() }]);
  touch(db, memoryId);
}

/** 当前生效的赞的时间 = 历史中最后一次 like。 */
function lastLikeAt(h: LikeHistoryEntry[]): string {
  return [...h].reverse().find((e) => e.action === 'like')?.at ?? '';
}

/** 累计赞（含合并继承，同一人只计一次）。 */
export function likeStats(db: Database, memoryId: Id): LikeStats {
  const ids = lineageIds(db, memoryId);
  const rows = db.query(
    `select l.memory_id, l.member_id, l.history, m.name from likes l join members m on m.id = l.member_id
     where l.active = 1 and l.memory_id in (${ids.map(() => '?').join(',')})`,
  ).all(...ids) as { memory_id: Id; member_id: Id; history: string; name: string }[];
  const byMember = new Map<Id, { id: Id; name: string; at: string; direct: boolean }>();
  for (const r of rows) {
    const at = lastLikeAt(JSON.parse(r.history));
    const prev = byMember.get(r.member_id);
    const direct = (prev?.direct ?? false) || r.memory_id === memoryId;
    byMember.set(r.member_id, { id: r.member_id, name: r.name, at: prev && prev.at > at ? prev.at : at, direct });
  }
  const likers = [...byMember.values()].sort((a, b) => b.at.localeCompare(a.at));
  return {
    total: likers.length,
    inherited: likers.filter((l) => !l.direct).length,
    likers: likers.map(({ id, name, at }) => ({ id, name, at })),
  };
}

/** 合并时继承来源记忆的信号（赞、收藏经由 lineage 计算）。 */
export function inherit(db: Database, fromIds: Id[], toId: Id): void {
  for (const from of fromIds) {
    if (from === toId) continue;
    db.run('insert into memory_lineage(to_id, from_id) values (?, ?) on conflict do nothing', [toId, from]);
  }
  touch(db, toId);
}

/** 某段时间内仍生效的赞数（排行用）。 */
export function likesSince(db: Database, memoryIds: Id[], since: string | null): Map<Id, number> {
  const out = new Map<Id, number>();
  for (const id of memoryIds) {
    const stats = likeStats(db, id);
    out.set(id, since ? stats.likers.filter((l) => l.at >= since).length : stats.total);
  }
  return out;
}
