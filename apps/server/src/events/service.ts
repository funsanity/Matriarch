import type { Database } from 'bun:sqlite';
import { applyProposal, rejectProposal } from '../curator/apply';
import { getProposal } from '../curator/proposals';
import { enqueueTrigger, relearnReason, triggerReason } from '../curator/triggers';
import { can } from '@matriarch/shared/permissions';
import type { EventType, Id, Member, Memory } from '@matriarch/shared/types';
import { actorOf } from '../audit/log';
import { assertCanIn } from '../auth/middleware';
import { getType } from '../catalog/types';
import { newId } from '../db';
import { httpError } from '../http/errors';
import { projectRoleOf } from '../members/repo';
import { getMemory, setStatus } from '../memories/store';
import { notify } from '../notify/deliver';
import { approveMemory, rejectMemory } from '../pipeline/approve-routes';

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
  // 证据失效、依赖版本不符 → 立即触发一次复审（同一记忆去重）
  const reason = e.memoryId ? triggerReason(e.type, e.payload) : null;
  if (reason) enqueueTrigger(db, e.memoryId!, reason, now);
  // 漏召回 → 排一次漏召回改写（整理 AI 补全召回线索）
  if (e.type === 'missed-recall' && e.memoryId) enqueueTrigger(db, e.memoryId, relearnReason(e.payload), now, { relearnEventId: id });
  // 问题复现 → 通知作者与维护者（复审已由 triggerReason 排队）
  if (e.type === 'pit-recurred' && e.memoryId) {
    const m = getMemory(db, e.memoryId);
    const p = (e.payload ?? {}) as { file?: string; line?: number };
    if (m) notifyPitRecurred(db, m, { file: p.file ?? null, line: p.line ?? null }, now);
  }
  return id;
}

/** 问题复现通知的去重窗口：同一记忆每人这段时间内最多一条。 */
export const PIT_NOTIFY_WINDOW_MS = 24 * 3600_000;

/** 通知作者与维护者"问题复现"；同一记忆 24 小时内已收到过的人跳过。 */
export function notifyPitRecurred(db: Database, m: Memory, loc: { file: string | null; line: number | null }, now: Date = new Date()): Id[] {
  const since = new Date(now.getTime() - PIT_NOTIFY_WINDOW_MS).toISOString();
  const recent = (db.query("select member_id from notifications where kind = 'pit-recurred' and json_extract(payload, '$.memoryId') = ? and created_at > ?").all(m.id, since) as { member_id: Id }[]).map((r) => r.member_id);
  return notify(db, 'pit-recurred', { memory: m, payload: { memoryId: m.id, title: m.title, projectId: m.projectId, file: loc.file, line: loc.line }, exclude: recent }, now);
}

/** 关闭某记忆某类型的全部未处理事件（例如记忆被批准后关闭 pending-approval）。 */
export function closeEventsFor(
  db: Database,
  memoryId: Id,
  type: EventType,
  resolution: string,
  resolvedBy: Id | null,
  now: Date = new Date(),
  dedupeKey?: string,
): void {
  db.run(
    `update events set status = 'resolved', resolution = ?, resolved_by = ?, resolved_at = ? where memory_id = ? and type = ? and status = 'open'${dedupeKey ? ' and dedupe_key = ?' : ''}`,
    [resolution, resolvedBy, now.toISOString(), memoryId, type, ...(dedupeKey ? [dedupeKey] : [])],
  );
}

export interface EventRow {
  id: Id;
  type: EventType;
  projectId: Id;
  memoryId: Id | null;
  memoryTitle: string | null;
  payload: unknown;
  status: 'open' | 'resolved';
  resolution: string | null;
  resolvedBy: Id | null;
  createdAt: string;
  resolvedAt: string | null;
}

function eventFromRow(r: any): EventRow {
  return {
    id: r.id,
    type: r.type,
    projectId: r.project_id,
    memoryId: r.memory_id,
    memoryTitle: r.title ?? null,
    payload: JSON.parse(r.payload),
    status: r.status,
    resolution: r.resolution,
    resolvedBy: r.resolved_by,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  };
}

export function getEvent(db: Database, id: Id): EventRow | null {
  const r = db.query('select e.*, m.title from events e left join memories m on m.id = e.memory_id where e.id = ?').get(id);
  return r ? eventFromRow(r) : null;
}

/** 只返回成员有 event.resolve 权限的项目的事件。 */
export function listEvents(db: Database, member: Member, filter: { projectId?: Id; type?: EventType; open?: boolean } = {}): EventRow[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (filter.projectId) (where.push('e.project_id = ?'), args.push(filter.projectId));
  if (filter.type) (where.push('e.type = ?'), args.push(filter.type));
  if (filter.open !== undefined) (where.push('e.status = ?'), args.push(filter.open ? 'open' : 'resolved'));
  const rows = db.query(
    `select e.*, m.title from events e left join memories m on m.id = e.memory_id ${where.length ? `where ${where.join(' and ')}` : ''} order by e.created_at desc limit 500`,
  ).all(...args) as any[];
  const allowed = new Map<Id, boolean>();
  const ok = (projectId: Id) => {
    if (!allowed.has(projectId)) allowed.set(projectId, can(member, 'event.resolve', projectRoleOf(db, member.id, projectId)));
    return allowed.get(projectId)!;
  };
  return rows.filter((r) => ok(r.project_id)).map(eventFromRow);
}

export type ResolveAction = 'approve' | 'reject' | 'dismiss' | 'recycle' | 'note' | 'apply';

/** 处理事件：approve/reject 仅用于待审核；recycle 把记忆送进回收站；dismiss/note 只关闭事件。 */
export function resolveEvent(db: Database, id: Id, actor: Member, action: ResolveAction, note: string | undefined, now: Date = new Date()): EventRow {
  const ev = getEvent(db, id);
  if (!ev) httpError(404, 'NOT_FOUND');
  assertCanIn(db, actor, 'event.resolve', ev.projectId);
  if (ev.status !== 'open') httpError(409, 'CONFLICT', '事件已处理');
  if (ev.type === 'review-suggestion' && (action === 'apply' || action === 'reject')) {
    // 整理建议：确认 = 执行建议，拒绝 = 拒绝建议（事件随建议关闭）
    const p = getProposal(db, (ev.payload as { proposalId?: Id }).proposalId ?? '');
    if (!p) httpError(404, 'NOT_FOUND', '建议不存在');
    if (action === 'apply') applyProposal(db, p, actorOf(actor), now);
    else rejectProposal(db, p, actorOf(actor), note, now);
    return getEvent(db, id)!;
  }
  if (action === 'apply') httpError(422, 'VALIDATION', '只有整理建议可以执行');
  if ((action === 'approve' || action === 'reject') && ev.type !== 'pending-approval') httpError(422, 'VALIDATION', '只有待审核事件可以批准或驳回');
  if ((action === 'approve' || action === 'reject' || action === 'recycle') && !ev.memoryId) httpError(422, 'VALIDATION', '事件没有关联记忆');
  db.transaction(() => {
    if (action === 'approve') {
      approveMemory(db, actor, ev.memoryId!, now);
    } else if (action === 'reject') {
      rejectMemory(db, actor, ev.memoryId!, note, now);
    } else if (action === 'recycle') {
      const m = getMemory(db, ev.memoryId!);
      if (!m) httpError(404, 'NOT_FOUND');
      assertCanIn(db, actor, 'memory.delete', m.projectId);
      if (getType(db, m.typeId)?.name === '团队标准' && actor.kind !== 'human') httpError(403, 'HUMAN_ONLY', '删除团队标准只能由人类执行');
      if (m.status !== 'recycled') setStatus(db, m.id, 'recycled', actorOf(actor), now, { action: 'delete' });
    }
    const resolution = note?.trim() ? `${action}: ${note.trim()}` : action;
    db.run("update events set status = 'resolved', resolution = ?, resolved_by = ?, resolved_at = ? where id = ? and status = 'open'", [resolution, actor.id, now.toISOString(), id]);
    if (action === 'reject' || action === 'recycle') closeEventsFor(db, ev.memoryId!, 'pending-approval', action, actor.id, now);
  })();
  return getEvent(db, id)!;
}
