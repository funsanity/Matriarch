import type { Database } from 'bun:sqlite';
import type { EventType, Id } from '@matriarch/shared/types';
import { newId } from '../db';

export interface RaiseEventInput {
  type: EventType;
  projectId: Id;
  memoryId?: Id;
  payload: unknown;
  dedupeKey?: string;
}

/** 新建待处理事件；同 dedupeKey 已有未处理事件时返回其 id，不重复创建。 */
export function raiseEvent(db: Database, e: RaiseEventInput, now: Date = new Date()): Id {
  if (e.dedupeKey) {
    const open = db.query("select id from events where dedupe_key = ? and status = 'open'").get(e.dedupeKey) as { id: Id } | null;
    if (open) return open.id;
  }
  const id = newId();
  db.run('insert into events(id, type, project_id, memory_id, payload, dedupe_key, created_at) values (?, ?, ?, ?, ?, ?, ?)', [
    id, e.type, e.projectId, e.memoryId ?? null, JSON.stringify(e.payload ?? {}), e.dedupeKey ?? null, now.toISOString(),
  ]);
  return id;
}

/** 关闭某记忆某类型的全部未处理事件（例如记忆被批准后关闭 pending-approval）。 */
export function closeEventsFor(db: Database, memoryId: Id, type: EventType, resolution: string, resolvedBy: Id | null, now: Date = new Date()): void {
  db.run("update events set status = 'resolved', resolution = ?, resolved_by = ?, resolved_at = ? where memory_id = ? and type = ? and status = 'open'", [
    resolution, resolvedBy, now.toISOString(), memoryId, type,
  ]);
}
