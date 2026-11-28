import type { Database } from 'bun:sqlite';
import type { Id, MirrorConfig } from '@matriarch/shared/types';
import type { Actor } from '../audit/log';
import { json, newId } from '../db/index';

export type MirrorOp = 'upsert' | 'remove' | 'full';

export interface MirrorItem {
  id: Id;
  projectId: Id;
  memoryId: Id | null;
  op: MirrorOp;
  actor: Actor;
  createdAt: string;
  error: string | null;
}

const queuedListeners = new WeakMap<Database, (() => void)[]>();

/** 有新队列项时回调（服务端据此异步触发 drainMirror）；回调在入队的事务内同步执行，需自行延后。 */
export function onMirrorQueued(db: Database, fn: () => void): void {
  queuedListeners.set(db, [...(queuedListeners.get(db) ?? []), fn]);
}

export const DEFAULT_MIRROR: MirrorConfig = { mode: 'off', url: null, branch: 'main' };

export function readMirrorConfig(db: Database, projectId: Id): MirrorConfig {
  const r = db.query('select mirror from projects where id = ?').get(projectId) as { mirror: string } | null;
  return { ...DEFAULT_MIRROR, ...json.parse<Partial<MirrorConfig>>(r?.mirror, {}) };
}

/** 入队一项镜像变更（同一事务内调用）。项目未开启镜像时不入队，返回 false。 */
export function enqueueMirror(db: Database, memoryId: Id, op: MirrorOp, actor: Actor, now: Date = new Date()): boolean {
  const r = db.query('select project_id from memories where id = ?').get(memoryId) as { project_id: Id } | null;
  if (!r) return false;
  return enqueueFor(db, r.project_id, memoryId, op, actor, now);
}

/** 按项目入队；`full` 项不带记忆。 */
export function enqueueFor(db: Database, projectId: Id, memoryId: Id | null, op: MirrorOp, actor: Actor, now: Date = new Date()): boolean {
  if (readMirrorConfig(db, projectId).mode === 'off') return false;
  db.run('insert into mirror_queue(id, project_id, memory_id, op, actor, created_at) values (?, ?, ?, ?, ?, ?)', [
    newId(), projectId, memoryId, op, json.str(actor), now.toISOString(),
  ]);
  for (const fn of queuedListeners.get(db) ?? []) {
    try {
      fn();
    } catch (err) {
      console.error('mirror queued listener failed', err);
    }
  }
  return true;
}

/** 某项目未完成的队列项（按入队顺序）。 */
export function pendingItems(db: Database, projectId: Id): MirrorItem[] {
  return (db.query('select * from mirror_queue where project_id = ? and done_at is null order by rowid').all(projectId) as any[]).map((r) => ({
    id: r.id,
    projectId: r.project_id,
    memoryId: r.memory_id ?? null,
    op: r.op,
    actor: json.parse<Actor>(r.actor, { kind: 'system-ai', role: 'curator' }),
    createdAt: r.created_at,
    error: r.error ?? null,
  }));
}

export function markDone(db: Database, id: Id, now: Date): void {
  db.run('update mirror_queue set done_at = ?, error = null where id = ?', [now.toISOString(), id]);
}

export function markFailed(db: Database, id: Id, error: string): void {
  db.run('update mirror_queue set error = ? where id = ?', [error, id]);
}

export function pendingCount(db: Database, projectId: Id): number {
  return (db.query('select count(*) n from mirror_queue where project_id = ? and done_at is null').get(projectId) as { n: number }).n;
}
