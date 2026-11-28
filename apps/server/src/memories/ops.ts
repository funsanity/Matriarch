import type { Database } from 'bun:sqlite';
import type { Id, Memory, MemoryContent, MemoryStatus } from '@matriarch/shared/types';
import { audit, type Actor } from '../audit/log';
import { getType, getTypeByName } from '../catalog/types';
import { httpError } from '../http/errors';
import { notify } from '../notify/deliver';
import { touch } from '../social/likes';
import { getMemory, getSnapshot, insertMemory, setStatus, updateMemory, type MemoryPatch } from './store';

/**
 * 成组记忆操作（二期）。每个操作在一个事务里完成，写一条可撤销的成组审计；
 * 成组内部逐条状态变化用 `merge-source` / `promote-source`，不可单独撤销。
 */

export interface GroupItem { id: Id; status: MemoryStatus; version: number; mergedInto: Id | null }
export interface GroupState { items: GroupItem[]; target?: { id: Id; version: number }; inherited?: Id[]; created?: Id }

const itemOf = (m: Memory): GroupItem => ({ id: m.id, status: m.status, version: m.version, mergedInto: m.mergedInto });

export function isTeamStandard(db: Database, m: Memory): boolean {
  return getType(db, m.typeId)?.name === '团队标准';
}

function mustLoad(db: Database, id: Id): Memory {
  const m = getMemory(db, id);
  if (!m) httpError(404, 'NOT_FOUND', `记忆不存在：${id}`);
  return m;
}

function contentPatch(c: Partial<MemoryContent>): MemoryPatch {
  const p: MemoryPatch = {};
  if (c.title !== undefined) p.title = c.title;
  if (c.summary !== undefined) p.summary = c.summary;
  if (c.body !== undefined) p.body = c.body;
  if (c.triggers !== undefined) p.triggers = c.triggers;
  if (c.appliesTo !== undefined) p.appliesTo = c.appliesTo;
  if (c.checkRule !== undefined) p.checkRule = c.checkRule;
  return p;
}

/** 写入合并继承关系，返回本次新增的来源（撤销时只删这些）。 */
function inheritNew(db: Database, fromIds: Id[], toId: Id): Id[] {
  const added: Id[] = [];
  for (const from of fromIds) {
    if (from === toId) continue;
    const r = db.run('insert into memory_lineage(to_id, from_id) values (?, ?) on conflict do nothing', [toId, from]);
    if (r.changes > 0) added.push(from);
  }
  touch(db, toId);
  return added;
}

function uninherit(db: Database, fromIds: Id[], toId: Id): void {
  for (const from of fromIds) db.run('delete from memory_lineage where to_id = ? and from_id = ?', [toId, from]);
  touch(db, toId);
}

function assertSources(db: Database, actor: Actor, sources: Memory[], what: string): void {
  for (const m of sources) {
    if (m.status === 'merged' || m.status === 'recycled') httpError(409, 'CONFLICT', `${m.id} 已合并或已删除`);
    if (isTeamStandard(db, m) && actor.kind !== 'human') httpError(403, 'HUMAN_ONLY', `${what}团队标准只能由人类执行`);
  }
}

/** 合并：fromIds → merged 指向 toId，继承点赞与收藏；可选同时改写目标内容（新版本）。 */
export function mergeMemories(
  db: Database,
  actor: Actor,
  toId: Id,
  fromIds: Id[],
  opts: { content?: Partial<MemoryContent>; now?: Date } = {},
): { auditId: Id; memory: Memory } {
  const now = opts.now ?? new Date();
  return db.transaction(() => {
    const to = mustLoad(db, toId);
    if (to.status !== 'active') httpError(409, 'CONFLICT', '只能合并到已生效的记忆');
    const ids = [...new Set(fromIds)];
    if (ids.length === 0) httpError(422, 'VALIDATION', '没有要合并的记忆');
    if (ids.includes(toId)) httpError(422, 'VALIDATION', '不能合并到自己');
    const sources = ids.map((id) => mustLoad(db, id));
    assertSources(db, actor, sources, '合并');
    const before: GroupState = { items: sources.map(itemOf), target: { id: to.id, version: to.version } };
    let target = to;
    const patch = opts.content ? contentPatch(opts.content) : {};
    if (Object.keys(patch).length > 0) target = updateMemory(db, to.id, patch, to.version, actor, now, { action: 'merge-content' });
    for (const m of sources) setStatus(db, m.id, 'merged', actor, now, { action: 'merge-source', mergedInto: to.id });
    const inherited = inheritNew(db, ids, to.id);
    const after: GroupState = { items: ids.map((id) => itemOf(getMemory(db, id)!)), target: { id: to.id, version: target.version }, inherited };
    const auditId = audit(db, { actor, action: 'merge', target: to.id, before, after }, now);
    return { auditId, memory: getMemory(db, to.id)! };
  })();
}

/** 升级为团队标准：由来源提炼一条新标准，来源并入它；来源跨项目时放到公共知识库。 */
export function promoteToStandard(
  db: Database,
  actor: Actor,
  sourceIds: Id[],
  content: MemoryContent,
  opts: { projectId?: Id; now?: Date } = {},
): { auditId: Id; memory: Memory } {
  const now = opts.now ?? new Date();
  return db.transaction(() => {
    const ids = [...new Set(sourceIds)];
    if (ids.length === 0) httpError(422, 'VALIDATION', '没有来源记忆');
    const sources = ids.map((id) => mustLoad(db, id));
    assertSources(db, actor, sources, '升级');
    const type = getTypeByName(db, '团队标准');
    if (!type) httpError(500, 'INTERNAL', '缺少团队标准类型');
    const projects = new Set(sources.map((m) => m.projectId));
    const publicId = (db.query("select id from projects where code = 'public'").get() as { id: Id }).id;
    const projectId = opts.projectId ?? (projects.size === 1 ? sources[0]!.projectId : publicId);
    const uniq = <T>(xs: T[]) => [...new Set(xs)];
    const first = sources[0]!;
    const memory = insertMemory(db, {
      projectId,
      typeId: type.id,
      languageIds: uniq(sources.flatMap((m) => m.languageIds)),
      tags: uniq(sources.flatMap((m) => m.tags)),
      title: content.title,
      summary: content.summary,
      body: content.body,
      triggers: content.triggers,
      appliesTo: content.appliesTo ?? [],
      status: 'active',
      authorId: first.authorId,
      tool: first.tool,
      source: first.source,
      evidence: sources.flatMap((m) => m.evidence).slice(0, 20),
      review: { score: Math.max(...sources.map((m) => m.review.score)), comments: `由 ${ids.length} 条记忆升级为团队标准`, model: '' },
      threadId: null,
      mergedInto: null,
      approvedBy: actor.kind === 'system-ai' ? null : actor.memberId,
      expiresAt: null,
    }, actor, now);
    const before: GroupState = { items: sources.map(itemOf) };
    for (const m of sources) setStatus(db, m.id, 'merged', actor, now, { action: 'promote-source', mergedInto: memory.id, silent: true });
    const inherited = inheritNew(db, ids, memory.id);
    const after: GroupState = { items: ids.map((id) => itemOf(getMemory(db, id)!)), created: memory.id, inherited, target: { id: memory.id, version: memory.version } };
    const auditId = audit(db, { actor, action: 'promote', target: memory.id, before, after }, now);
    const exclude = actor.kind === 'system-ai' ? [] : [actor.memberId];
    for (const m of sources) {
      notify(db, 'promoted', { memory: m, payload: { memoryId: memory.id, title: memory.title, fromId: m.id, fromTitle: m.title, projectId: memory.projectId }, exclude }, now);
    }
    return { auditId, memory: getMemory(db, memory.id)! };
  })();
}

/** 改写内容（整理 AI 更新、漏召回改写、回滚共用）；baseVersion 不一致 409。 */
export function updateContent(
  db: Database,
  actor: Actor,
  id: Id,
  content: Partial<MemoryContent>,
  baseVersion: number,
  action: 'update' | 'relearn' | 'rollback',
  now: Date = new Date(),
): { auditId: Id; memory: Memory } {
  let auditId = '';
  const memory = updateMemory(db, id, contentPatch(content), baseVersion, actor, now, { action, onAudit: (a) => { auditId = a; } });
  return { auditId, memory };
}

/** 回滚：用某个历史版本的内容生成一个新版本。 */
export function rollbackMemory(db: Database, actor: Actor, id: Id, version: number, now: Date = new Date()): { auditId: Id; memory: Memory } {
  const cur = mustLoad(db, id);
  const snap = getSnapshot(db, id, version);
  if (!snap) httpError(404, 'NOT_FOUND', `没有版本 ${version}`);
  let auditId = '';
  const memory = updateMemory(db, id, snapshotPatch(snap), cur.version, actor, now, { action: 'rollback', onAudit: (a) => { auditId = a; } });
  return { auditId, memory };
}

function snapshotPatch(s: Memory): MemoryPatch {
  return {
    typeId: s.typeId, languageIds: s.languageIds, tags: s.tags, title: s.title, summary: s.summary, body: s.body,
    triggers: s.triggers, appliesTo: s.appliesTo, evidence: s.evidence, expiresAt: s.expiresAt, checkRule: s.checkRule ?? null,
  };
}

function statusOp(db: Database, actor: Actor, id: Id, status: MemoryStatus, action: string, now: Date): { auditId: Id } {
  const m = mustLoad(db, id);
  if (status === 'recycled' && isTeamStandard(db, m) && actor.kind !== 'human') httpError(403, 'HUMAN_ONLY', '删除团队标准只能由人类执行');
  if (m.status === status) httpError(409, 'CONFLICT', `已经是 ${status}`);
  let auditId = '';
  setStatus(db, id, status, actor, now, { action, onAudit: (a) => { auditId = a; } });
  return { auditId };
}

export const expireMemory = (db: Database, actor: Actor, id: Id, now: Date = new Date()) => statusOp(db, actor, id, 'expired', 'expire', now);
export const deleteMemory = (db: Database, actor: Actor, id: Id, now: Date = new Date()) => statusOp(db, actor, id, 'recycled', 'delete', now);

// ---------------- 撤销 ----------------

function sameItem(m: Memory | null, it: GroupItem): boolean {
  return !!m && m.status === it.status && m.version === it.version && (m.mergedInto ?? null) === (it.mergedInto ?? null);
}

/** 把记忆内容恢复为某版本的快照（生成新版本）。 */
export function restoreVersion(db: Database, id: Id, version: number, actor: Actor, now: Date, action: string): Memory {
  const cur = mustLoad(db, id);
  const snap = getSnapshot(db, id, version);
  if (!snap) httpError(409, 'CONFLICT', `缺少版本 ${version} 的快照`);
  return updateMemory(db, id, snapshotPatch(snap), cur.version, actor, now, { action });
}

/** 撤销成组合并 / 升级。调用方负责事务与把审计标记为已撤销。 */
export function undoGroup(db: Database, action: 'merge' | 'promote', before: GroupState, after: GroupState, actor: Actor, now: Date): void {
  // 先全部核对，再动手：任何一项已变化就整体拒绝
  for (const it of after.items) {
    if (!sameItem(getMemory(db, it.id), it)) httpError(409, 'CONFLICT', `记忆 ${it.id} 状态已变化，不能撤销`);
  }
  const target = after.target ? getMemory(db, after.target.id) : null;
  if (action === 'promote') {
    if (!target || (target.status !== 'active' && target.status !== 'pending') || target.version !== after.target!.version) {
      httpError(409, 'CONFLICT', '新标准已被修改或删除，不能撤销');
    }
  }
  const contentChanged = action === 'merge' && before.target && after.target && after.target.version !== before.target.version;
  if (contentChanged && target!.version !== after.target!.version) httpError(409, 'CONFLICT', '合并目标已被再次修改，不能撤销');

  for (const it of before.items) {
    setStatus(db, it.id, it.status, actor, now, { action: `undo-${action}`, mergedInto: it.mergedInto ?? undefined });
  }
  if (after.target && after.inherited?.length) uninherit(db, after.inherited, after.target.id);
  if (action === 'promote') {
    setStatus(db, after.created!, 'recycled', actor, now, { action: 'undo-promote' });
  } else if (contentChanged) {
    restoreVersion(db, after.target!.id, before.target!.version, actor, now, 'undo-merge');
  }
}
