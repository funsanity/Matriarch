import type { Database } from 'bun:sqlite';
import type { FeedbackValue, Id, Member } from '@matriarch/shared/types';
import { newId } from '../db';
import { httpError } from '../http/errors';
import { getMemory } from '../memories/store';
import { touch } from './likes';

/** 记录反馈并计入质量分。同一成员、同一记忆、同一值每天只计一次（防止重复会话刷分）。返回是否新记录。 */
export function recordFeedback(db: Database, member: Member, memoryId: Id, value: FeedbackValue, reason?: string, now: Date = new Date()): boolean {
  if (!getMemory(db, memoryId)) httpError(404, 'NOT_FOUND');
  const day = now.toISOString().slice(0, 10);
  const dup = db.query('select 1 from feedback where memory_id = ? and member_id = ? and value = ? and substr(created_at, 1, 10) = ?').get(memoryId, member.id, value, day);
  if (dup) return false;
  db.run('insert into feedback(id, memory_id, member_id, value, reason, created_at) values (?, ?, ?, ?, ?, ?)', [
    newId(), memoryId, member.id, value, reason?.slice(0, 2000) ?? null, now.toISOString(),
  ]);
  if (value === 'useful') db.run('update memories set useful_total = useful_total + 1 where id = ?', [memoryId]);
  if (value === 'wrong') db.run('update memories set wrong_total = wrong_total + 1 where id = ?', [memoryId]);
  touch(db, memoryId);
  return true;
}
