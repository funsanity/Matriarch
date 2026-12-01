import type { Database } from 'bun:sqlite';
import type { Id, Member, RecallEntry } from '@matriarch/shared/types';
import { publicProjectId } from '../catalog/projects';
import { httpError } from '../http/errors';
import { getMemory, memoryFromRow } from '../memories/store';
import { toRecallEntry } from '../search/ranking';

export interface FavoriteEntry extends RecallEntry { pushUntil: string | null; pushing: boolean }

const DAY_MS = 86400_000;
export const DEFAULT_PUSH_DAYS = 7;

/** 收藏的归属方：Agent = [自己, 负责人]；人类 = [自己, ...名下 Agent]。 */
export function favoriteOwners(db: Database, member: Member): Id[] {
  if (member.kind === 'agent') return member.ownerId ? [member.id, member.ownerId] : [member.id];
  const agents = db.query("select id from members where owner_id = ? and kind = 'agent' order by created_at").all(member.id) as { id: Id }[];
  return [member.id, ...agents.map((a) => a.id)];
}

/** 推送截止时间：undefined → 7 天；null → null（长期推送）。 */
export function pushUntilFor(days: number | null | undefined, now: Date): string | null {
  if (days === null) return null;
  return new Date(now.getTime() + (days ?? DEFAULT_PUSH_DAYS) * DAY_MS).toISOString();
}

/** push_until 为 null = 长期推送；否则截止时间在 now 之后才算推送中。 */
export function isPushing(pushUntil: string | null, now: Date): boolean {
  return pushUntil === null || pushUntil > now.toISOString();
}

/** 收藏（或更新有效期）。已有行只更新 push_until；人类调用时同步名下 Agent 已有的行。 */
export function favorite(db: Database, member: Member, memoryId: Id, now: Date = new Date(), days?: number | null): void {
  if (!getMemory(db, memoryId)) httpError(404, 'NOT_FOUND');
  const until = pushUntilFor(days, now);
  // 合并后的 pushUntil 依赖本人与名下 Agent 的行一起变化：放在同一事务里
  db.transaction(() => {
    db.run(
      'insert into favorites(member_id, memory_id, created_at, push_until) values (?, ?, ?, ?) on conflict(member_id, memory_id) do update set push_until = excluded.push_until',
      [member.id, memoryId, now.toISOString(), until],
    );
    if (member.kind === 'human') {
      const agents = favoriteOwners(db, member).slice(1);
      if (agents.length > 0) {
        db.run(`update favorites set push_until = ? where memory_id = ? and member_id in (${agents.map(() => '?').join(',')})`, [until, memoryId, ...agents]);
      }
    }
  })();
}

/** 取消收藏：人类删自己和名下 Agent 的行；Agent 只删自己的行。 */
export function unfavorite(db: Database, member: Member, memoryId: Id): void {
  db.transaction(() => {
    const ids = member.kind === 'human' ? favoriteOwners(db, member) : [member.id];
    db.run(`delete from favorites where memory_id = ? and member_id in (${ids.map(() => '?').join(',')})`, [memoryId, ...ids]);
  })();
}

/** 收藏的已生效记忆（项目 + 公共库）；推送中的在前，组内最近收藏在前；pushUntil 取最晚值（null 最晚）。 */
export function favoritesFor(
  db: Database,
  member: Member,
  projectId: Id,
  limit = 10,
  opts: { pushingOnly?: boolean; now?: Date } = {},
): FavoriteEntry[] {
  const now = opts.now ?? new Date();
  const owners = favoriteOwners(db, member);
  const projects = [...new Set([projectId, publicProjectId(db)])];
  const rows = db.query(
    `select m.*, f.created_at fav_at, f.push_until from favorites f join memories m on m.id = f.memory_id
     where f.member_id in (${owners.map(() => '?').join(',')}) and m.status = 'active' and m.project_id in (${projects.map(() => '?').join(',')})`,
  ).all(...owners, ...projects) as any[];
  const merged = new Map<Id, { row: any; favAt: string; until: string | null }>();
  for (const r of rows) {
    const cur = merged.get(r.id);
    if (!cur) { merged.set(r.id, { row: r, favAt: r.fav_at, until: r.push_until ?? null }); continue; }
    if (r.fav_at > cur.favAt) cur.favAt = r.fav_at;
    if (cur.until !== null && (r.push_until === null || r.push_until > cur.until)) cur.until = r.push_until ?? null;
  }
  const items = [...merged.values()].map((x) => ({ ...x, pushing: isPushing(x.until, now) }));
  return items
    .filter((x) => !opts.pushingOnly || x.pushing)
    .sort((a, b) => Number(b.pushing) - Number(a.pushing) || (a.favAt < b.favAt ? 1 : a.favAt > b.favAt ? -1 : 0))
    .slice(0, limit)
    .map((x) => ({ ...toRecallEntry(db, memoryFromRow(x.row), x.row.avoided_total ?? 0), pushUntil: x.until, pushing: x.pushing }));
}
