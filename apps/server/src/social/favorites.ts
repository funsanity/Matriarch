import type { Database } from 'bun:sqlite';
import type { Id, Member, RecallEntry } from '@matriarch/shared/types';
import { publicProjectId } from '../catalog/projects';
import { httpError } from '../http/errors';
import { getMemory, memoryFromRow } from '../memories/store';
import { toRecallEntry } from '../search/ranking';

export function favorite(db: Database, member: Member, memoryId: Id, now: Date = new Date()): void {
  if (!getMemory(db, memoryId)) httpError(404, 'NOT_FOUND');
  db.run('insert into favorites(member_id, memory_id, created_at) values (?, ?, ?) on conflict do nothing', [member.id, memoryId, now.toISOString()]);
}

export function unfavorite(db: Database, member: Member, memoryId: Id): void {
  db.run('delete from favorites where member_id = ? and memory_id = ?', [member.id, memoryId]);
}

/** 收藏的已生效记忆（项目 + 公共库），最近收藏在前；Agent = 自己 ∪ 负责人的收藏。 */
export function favoritesFor(db: Database, member: Member, projectId: Id, limit = 10): RecallEntry[] {
  const owners = member.kind === 'agent' && member.ownerId ? [member.id, member.ownerId] : [member.id];
  const projects = [...new Set([projectId, publicProjectId(db)])];
  const rows = db.query(
    `select m.*, max(f.created_at) fav_at from favorites f join memories m on m.id = f.memory_id
     where f.member_id in (${owners.map(() => '?').join(',')}) and m.status = 'active' and m.project_id in (${projects.map(() => '?').join(',')})
     group by m.id order by fav_at desc limit ?`,
  ).all(...owners, ...projects, limit) as any[];
  return rows.map((r) => toRecallEntry(db, memoryFromRow(r), r.avoided_total ?? 0));
}
