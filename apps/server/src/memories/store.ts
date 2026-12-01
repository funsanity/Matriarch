import type { Database } from 'bun:sqlite';
import type { Id, Memory, MemoryStatus } from '@matriarch/shared/types';
import { audit, type Actor } from '../audit/log';
import { json, newId, nextSeq } from '../db/index';
import { httpError } from '../http/errors';
import { normalizeEvidence } from '@matriarch/shared/portable';

export type { Actor };
export type NewMemory = Omit<Memory, 'id' | 'version' | 'createdAt' | 'updatedAt'>;
export type MemoryChange = 'activated' | 'updated' | 'deleted' | 'merged' | 'expired';
type Listener = (memory: Memory, change: MemoryChange, actor: Actor) => void;

const listeners = new WeakMap<Database, Listener[]>();

/** 订阅记忆变更（通知等模块使用）。 */
export function onMemoryChanged(db: Database, fn: Listener): void {
  listeners.set(db, [...(listeners.get(db) ?? []), fn]);
}

type Pending = { m: Memory; change: MemoryChange; actor: Actor };
/** deferEmits 期间的事件缓冲（每个 db 一份；存在即处于延迟模式，嵌套时只有最外层负责触发 / 丢弃）。 */
const deferred = new WeakMap<Database, Pending[]>();

/**
 * 在 fn 执行期间缓存变更事件；fn 正常返回后按顺序触发，抛错则丢弃。可嵌套。
 * fn 必须是同步的（不能 await）：缓冲按 db 而不是按调用栈，await 期间同一 db 上别处发出的事件也会被缓存。
 * 嵌套的内层 fn 抛错时，只丢弃内层已缓存的事件（即使外层 fn 捕获了这个错误继续运行），不影响外层已缓存的事件。
 * 调用方负责在 fn 里开事务：`deferEmits(db, () => db.transaction(...)())`。
 */
export function deferEmits<T>(db: Database, fn: () => T): T {
  const outer = deferred.get(db);
  if (outer) {
    const len = outer.length;
    try {
      return fn();
    } catch (err) {
      outer.splice(len);
      throw err;
    }
  }
  const buf: Pending[] = [];
  deferred.set(db, buf);
  let result: T;
  try {
    result = fn();
  } catch (err) {
    deferred.delete(db);
    throw err;
  }
  deferred.delete(db);
  for (const e of buf) dispatch(db, e.m, e.change, e.actor);
  return result;
}

function emit(db: Database, m: Memory, change: MemoryChange, actor: Actor): void {
  const buf = deferred.get(db);
  if (buf) buf.push({ m, change, actor });
  else dispatch(db, m, change, actor);
}

function dispatch(db: Database, m: Memory, change: MemoryChange, actor: Actor): void {
  for (const fn of listeners.get(db) ?? []) {
    try {
      fn(m, change, actor);
    } catch (err) {
      console.error('memory listener failed', err);
    }
  }
}

export function memoryFromRow(r: any): Memory {
  return {
    id: r.id,
    projectId: r.project_id,
    typeId: r.type_id,
    languageIds: json.parse(r.language_ids, []),
    tags: json.parse(r.tags, []),
    title: r.title,
    summary: r.summary,
    body: json.parse(r.body, { problem: '', cause: '', attempts: '', solution: '', verification: '', limits: '' }),
    triggers: json.parse(r.triggers, { files: [], errorSignatures: [], keywords: [] }),
    appliesTo: json.parse(r.applies_to, []),
    status: r.status,
    authorId: r.author_id,
    tool: r.tool ?? null,
    source: json.parse(r.source, { kind: 'web', ref: '' }),
    evidence: json.parse(r.evidence, []),
    review: json.parse(r.review, { score: 0, comments: '', model: '' }),
    version: r.version,
    threadId: r.thread_id ?? null,
    mergedInto: r.merged_into ?? null,
    approvedBy: r.approved_by ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    expiresAt: r.expires_at ?? null,
    health: r.health ?? null,
    healthParts: json.parse(r.health_parts, null),
    reviewedAt: r.reviewed_at ?? null,
    checkRule: json.parse(r.check_rule, null),
  };
}

export function getMemory(db: Database, id: Id): Memory | null {
  const r = db.query('select * from memories where id = ?').get(id);
  return r ? memoryFromRow(r) : null;
}

/**
 * fresh：新插入的记忆（id 刚生成或已校验不存在）没有旧的全文索引行，跳过删除。
 * memory_id 是 FTS 的 unindexed 列，按它删除要扫描整张索引表，记忆多时每次写入都是 O(N)。
 */
function syncFts(db: Database, m: Memory, fresh = false): void {
  if (!fresh) db.run('delete from memory_fts where memory_id = ?', [m.id]);
  const b = m.body;
  db.run('insert into memory_fts(memory_id, title, summary, body_text, keywords) values (?, ?, ?, ?, ?)', [
    m.id,
    m.title,
    m.summary,
    [b.problem, b.cause, b.attempts, b.solution, b.verification, b.limits].join('\n'),
    // 触发条件里的报错特征和文件路径也要能检索到（Agent 常直接拿报错原文或文件名来搜）
    [...m.triggers.keywords, ...m.tags, ...m.triggers.errorSignatures, ...m.triggers.files].join('\n'),
  ]);
}

function snapshot(db: Database, m: Memory, actor: Actor, now: Date): void {
  db.run('insert into memory_versions(memory_id, version, snapshot, actor, created_at) values (?, ?, ?, ?, ?)', [
    m.id, m.version, JSON.stringify(m), JSON.stringify(actor), now.toISOString(),
  ]);
}

function writeRow(db: Database, m: Memory): void {
  db.run(
    `update memories set project_id = ?, type_id = ?, language_ids = ?, tags = ?, title = ?, summary = ?, body = ?, triggers = ?,
       applies_to = ?, status = ?, tool = ?, source = ?, evidence = ?, review = ?, version = ?, thread_id = ?, merged_into = ?,
       approved_by = ?, updated_at = ?, expires_at = ?, check_rule = ?, change_seq = ? where id = ?`,
    [
      m.projectId, m.typeId, json.str(m.languageIds), json.str(m.tags), m.title, m.summary, json.str(m.body), json.str(m.triggers),
      json.str(m.appliesTo), m.status, m.tool, json.str(m.source), json.str(m.evidence), json.str(m.review), m.version, m.threadId,
      m.mergedInto, m.approvedBy, m.updatedAt, m.expiresAt, m.checkRule ? json.str(m.checkRule) : null, nextSeq(db, 'memories'), m.id,
    ],
  );
}

export const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** opts.id：保留指定 id（迁移导入用）；不合法 422 BAD_ID，已存在 409 ID_EXISTS。 */
export function insertMemory(db: Database, input: NewMemory, actor: Actor, now: Date = new Date(), opts: { id?: Id } = {}): Memory {
  if (opts.id !== undefined) {
    if (!ULID_RE.test(opts.id)) httpError(422, 'BAD_ID', '编号格式不正确');
    if (db.query('select 1 from memories where id = ?').get(opts.id)) httpError(409, 'ID_EXISTS', '编号已存在');
  }
  const id = opts.id ?? newId();
  const at = now.toISOString();
  return db.transaction(() => {
    db.run(
      `insert into memories(id, project_id, type_id, title, summary, body, triggers, status, author_id, source, review, created_at, updated_at)
       values (?, ?, ?, '', '', '{}', '{}', ?, ?, '{}', '{}', ?, ?)`,
      [id, input.projectId, input.typeId, input.status, input.authorId, at, at],
    );
    const m: Memory = { ...input, evidence: normalizeEvidence(input.evidence), checkRule: input.checkRule ?? null, id, version: 1, createdAt: at, updatedAt: at };
    writeRow(db, m);
    syncFts(db, m, true);
    snapshot(db, m, actor, now);
    audit(db, { actor, action: 'create', target: id, before: null, after: { status: m.status } }, now);
    if (m.status === 'active') emit(db, m, 'activated', actor);
    return m;
  })();
}

export type MemoryPatch = Partial<Pick<Memory,
  'typeId' | 'languageIds' | 'tags' | 'title' | 'summary' | 'body' | 'triggers' | 'appliesTo' | 'evidence' | 'expiresAt' | 'threadId' | 'checkRule'>>;

/**
 * 修改记忆内容；baseVersion 与当前版本不一致时 409。
 * opts.ftsFresh：调用方已在同一事务里删掉了这条的全文索引行（批量导入一次性删除），这里不再逐条删除。
 */
export function updateMemory(
  db: Database,
  id: Id,
  patch: MemoryPatch,
  baseVersion: number,
  actor: Actor,
  now: Date = new Date(),
  opts: { action?: string; onAudit?: (auditId: Id) => void; ftsFresh?: boolean } = {},
): Memory {
  return db.transaction(() => {
    const cur = getMemory(db, id);
    if (!cur) httpError(404, 'NOT_FOUND');
    if (cur.version !== baseVersion) httpError(409, 'VERSION_CONFLICT', `当前版本为 ${cur.version}`);
    const next: Memory = { ...cur, ...patch, ...(patch.evidence ? { evidence: normalizeEvidence(patch.evidence) } : {}), version: cur.version + 1, updatedAt: now.toISOString() };
    writeRow(db, next);
    syncFts(db, next, !!opts.ftsFresh);
    snapshot(db, next, actor, now);
    const auditId = audit(db, { actor, action: opts.action ?? 'update', target: id, before: { version: cur.version }, after: { version: next.version, fields: Object.keys(patch) } }, now);
    opts.onAudit?.(auditId);
    if (next.status === 'active') emit(db, next, 'updated', actor);
    return next;
  })();
}

const CHANGE_FOR: Partial<Record<MemoryStatus, MemoryChange>> = {
  active: 'activated',
  recycled: 'deleted',
  merged: 'merged',
  expired: 'expired',
};

/** 改变记忆状态并写审计。action 默认 `status:<status>`；回收站状态会记录删除前状态。 */
export function setStatus(
  db: Database,
  id: Id,
  status: MemoryStatus,
  actor: Actor,
  now: Date = new Date(),
  extra: { action?: string; mergedInto?: Id; approvedBy?: Memory['approvedBy']; onAudit?: (auditId: Id) => void; silent?: boolean } = {},
): Memory {
  return db.transaction(() => {
    const cur = getMemory(db, id);
    if (!cur) httpError(404, 'NOT_FOUND');
    const at = now.toISOString();
    const next: Memory = {
      ...cur,
      status,
      updatedAt: at,
      mergedInto: extra.mergedInto ?? (status === 'merged' ? cur.mergedInto : null),
      approvedBy: extra.approvedBy !== undefined ? extra.approvedBy : cur.approvedBy,
    };
    writeRow(db, next);
    if (status === 'recycled') {
      db.run('update memories set status_before_delete = ?, deleted_at = ? where id = ?', [cur.status, at, id]);
    } else if (cur.status === 'recycled') {
      db.run('update memories set status_before_delete = null, deleted_at = null where id = ?', [id]);
    }
    const auditId = audit(db, {
      actor,
      action: extra.action ?? `status:${status}`,
      target: id,
      before: { status: cur.status, approvedBy: cur.approvedBy },
      after: { status, approvedBy: next.approvedBy, mergedInto: next.mergedInto },
    }, now);
    extra.onAudit?.(auditId);
    const change = CHANGE_FOR[status];
    if (change && cur.status !== status && !extra.silent) emit(db, next, change, actor);
    return next;
  })();
}

/** 读取某个版本的快照。 */
export function getSnapshot(db: Database, id: Id, version: number): Memory | null {
  const r = db.query('select snapshot from memory_versions where memory_id = ? and version = ?').get(id, version) as { snapshot: string } | null;
  return r ? (JSON.parse(r.snapshot) as Memory) : null;
}

/** 把记忆加入问题线；threadId 为 null 时以该记忆标题新建问题线。 */
export function appendToThread(db: Database, memoryId: Id, threadId: Id | null, now: Date = new Date()): Id {
  const m = getMemory(db, memoryId);
  if (!m) httpError(404, 'NOT_FOUND');
  let tid = threadId;
  if (!tid) {
    tid = newId();
    db.run('insert into threads(id, project_id, title, created_at) values (?, ?, ?, ?)', [tid, m.projectId, m.title, now.toISOString()]);
  } else if (!db.query('select 1 from threads where id = ?').get(tid)) {
    httpError(404, 'NOT_FOUND', '问题线不存在');
  }
  db.run('update memories set thread_id = ?, change_seq = ? where id = ?', [tid, nextSeq(db, 'memories'), memoryId]);
  return tid;
}

export function threadMembers(db: Database, threadId: Id): Memory[] {
  return (db.query('select * from memories where thread_id = ? order by created_at').all(threadId) as any[]).map(memoryFromRow);
}

/** 把到期的已生效记忆设为过期；返回处理条数。 */
export function expireDue(db: Database, now: Date = new Date()): number {
  const rows = db.query("select id from memories where status = 'active' and expires_at is not null and expires_at <= ?").all(now.toISOString()) as any[];
  for (const r of rows) setStatus(db, r.id, 'expired', { kind: 'system-ai', role: 'type-policy' }, now, { action: 'expire' });
  return rows.length;
}

export interface MemoryFilter {
  projectIds: Id[];
  statuses: MemoryStatus[];
  typeId?: Id;
  languageId?: Id;
  authorIds?: Id[];
  /** 只要健康分低于该值的（未计算的不算） */
  healthBelow?: number;
  sort?: 'updated' | 'health';
  limit?: number;
  offset?: number;
}

export function listMemories(db: Database, f: MemoryFilter): { memories: Memory[]; total: number } {
  if (f.projectIds.length === 0 || f.statuses.length === 0) return { memories: [], total: 0 };
  const where = [
    `project_id in (${f.projectIds.map(() => '?').join(',')})`,
    `status in (${f.statuses.map(() => '?').join(',')})`,
  ];
  const args: any[] = [...f.projectIds, ...f.statuses];
  if (f.typeId) { where.push('type_id = ?'); args.push(f.typeId); }
  if (f.languageId) { where.push('exists (select 1 from json_each(language_ids) where value = ?)'); args.push(f.languageId); }
  if (f.authorIds?.length) { where.push(`author_id in (${f.authorIds.map(() => '?').join(',')})`); args.push(...f.authorIds); }
  if (f.healthBelow !== undefined) { where.push('health is not null and health < ?'); args.push(f.healthBelow); }
  const w = where.join(' and ');
  const order = f.sort === 'health' ? 'coalesce(health, 101) asc, updated_at desc' : 'updated_at desc';
  const total = (db.query(`select count(*) n from memories where ${w}`).get(...args) as any).n;
  const rows = db.query(`select * from memories where ${w} order by ${order} limit ? offset ?`).all(...args, f.limit ?? 50, f.offset ?? 0) as any[];
  return { memories: rows.map(memoryFromRow), total };
}

function deleteForever(db: Database, ids: Id[]): void {
  db.transaction(() => {
    for (const id of ids) {
      for (const t of ['memory_versions', 'memory_fts']) db.run(`delete from ${t} where memory_id = ?`, [id]);
      for (const t of ['likes', 'favorites', 'feedback']) db.run(`delete from ${t} where memory_id = ?`, [id]);
      db.run('delete from memories where id = ?', [id]);
    }
  })();
}

/** 彻底删除回收站中的记忆（仅人类）。 */
export function purgeRecycled(db: Database, projectId?: Id): number {
  const rows = (projectId
    ? db.query("select id from memories where status = 'recycled' and project_id = ?").all(projectId)
    : db.query("select id from memories where status = 'recycled'").all()) as any[];
  deleteForever(db, rows.map((r) => r.id));
  return rows.length;
}

/**
 * 自动清理：彻底删除在回收站里超过 retentionDays 天的记忆；0 表示不自动删除。
 * 所在项目已删除的记忆跟随项目（项目可整体恢复），不单独清理。返回删除条数。
 */
export function purgeExpiredRecycled(db: Database, retentionDays: number, now: Date = new Date()): number {
  if (retentionDays <= 0) return 0;
  const cutoff = new Date(now.getTime() - retentionDays * 86400_000).toISOString();
  const rows = db.query(
    `select m.id from memories m join projects p on p.id = m.project_id
     where m.status = 'recycled' and m.deleted_at is not null and m.deleted_at < ? and p.deleted_at is null`,
  ).all(cutoff) as any[];
  deleteForever(db, rows.map((r) => r.id));
  return rows.length;
}
