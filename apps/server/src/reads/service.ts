import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { can, partyOf } from '@matriarch/shared/permissions';
import type { Id, Member } from '@matriarch/shared/types';
import { newId } from '../db';
import { raiseEvent } from '../events/service';
import { publicProjectId } from '../catalog/projects';
import { projectRoleOf } from '../members/repo';
import { getMemory } from '../memories/store';
import { notify } from '../notify/deliver';

export const ReadLogEntry = z.object({
  sessionKey: z.string().min(1).max(200),
  tool: z.string().min(1).max(50),
  at: z.string().datetime(),
  kind: z.enum(['search', 'get', 'inject', 'feedback', 'favorites']),
  query: z.string().max(2000).optional(),
  memoryIds: z.array(z.string()).max(100),
  reason: z.string().max(500).optional(),
  recallKind: z.enum(['session-start', 'prompt', 'pre-edit', 'on-error', 'search', 'favorites']).optional(),
  quota: z.object({ used: z.number().int().min(0), max: z.number().int().min(0) }).optional(),
});
export type ReadLogEntry = z.infer<typeof ReadLogEntry>;

export interface ReadLogRow extends ReadLogEntry {
  id: Id;
  memberId: Id;
  projectId: Id | null;
}

/** 上报里的记忆 id 只接受：存在、属于本项目或公共知识库、且调用方可读。 */
export function readableFilter(db: Database, member: Member, projectId: Id | null): (id: Id) => boolean {
  const pub = publicProjectId(db);
  const cache = new Map<Id, boolean>();
  return (id) => {
    if (!cache.has(id)) {
      const m = getMemory(db, id);
      cache.set(id, !!m && (m.projectId === projectId || m.projectId === pub) && can(member, 'memory.read', projectRoleOf(db, member.id, m.projectId)));
    }
    return cache.get(id)!;
  };
}

export function recordReads(db: Database, member: Member, projectId: Id | null, entries: ReadLogEntry[]): number {
  const readable = readableFilter(db, member, projectId);
  entries = entries.map((e) => ({ ...e, memoryIds: e.memoryIds.filter(readable) }));
  const insert = db.prepare(
    'insert into read_logs(id, member_id, project_id, session_key, tool, at, kind, query, memory_ids, reason, recall_kind, quota) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  db.transaction(() => {
    for (const e of entries) {
      insert.run(newId(), member.id, projectId, e.sessionKey, e.tool, e.at, e.kind, e.query ?? null, JSON.stringify(e.memoryIds), e.reason ?? null, e.recallKind ?? null, e.quota ? JSON.stringify(e.quota) : null);
    }
  })();
  return entries.length;
}

export function readFromRow(r: any): ReadLogRow {
  return {
    id: r.id,
    memberId: r.member_id,
    projectId: r.project_id,
    sessionKey: r.session_key,
    tool: r.tool,
    at: r.at,
    kind: r.kind,
    query: r.query ?? undefined,
    memoryIds: JSON.parse(r.memory_ids),
    reason: r.reason ?? undefined,
    recallKind: r.recall_kind ?? undefined,
    quota: r.quota ? JSON.parse(r.quota) : undefined,
  };
}

export const Verdict = z.object({
  failThenFix: z.object({ command: z.string().max(2000), errorText: z.string().max(8000) }).nullable(),
  avoided: z.array(z.string()).max(200),
  missed: z.array(z.object({
    memoryId: z.string(),
    at: z.string(),
    errorText: z.string().max(8000),
    /** 会话里改过的文件（仓库相对路径）与任务描述：漏召回自学习的线索。 */
    files: z.array(z.string().max(500)).max(50).optional(),
    task: z.string().max(4000).optional(),
  })).max(200),
});
export type Verdict = z.infer<typeof Verdict>;

/**
 * 记录会话报告（同一成员同一会话重复上报时以最新为准，计数只增量累加）：
 * avoided → memories.avoided_total；missed → missed-recall 事件（随之排一次漏召回改写）；failThenFix → 给责任方发 capture-reminder。
 */
export function recordSessionReport(
  db: Database,
  member: Member,
  r: { sessionKey: string; tool: string; projectId: Id; verdict: Verdict },
  now: Date = new Date(),
): void {
  const prev = db.query('select id, verdict from session_reports where member_id = ? and session_key = ?').get(member.id, r.sessionKey) as { id: Id; verdict: string } | null;
  const before: Verdict = prev ? JSON.parse(prev.verdict) : { failThenFix: null, avoided: [], missed: [] };
  const valid = readableFilter(db, member, r.projectId);
  // 漏召回会把上报的任务描述与报错交给整理 AI 改写记忆：只接受能写记忆的角色（访客的忽略）
  const mayReportMissed = (id: Id) => {
    const mem = getMemory(db, id);
    return !!mem && can(member, 'memory.create', projectRoleOf(db, member.id, mem.projectId));
  };
  const verdict: Verdict = { ...r.verdict, avoided: [...new Set(r.verdict.avoided)].filter(valid), missed: r.verdict.missed.filter((m) => valid(m.memoryId) && mayReportMissed(m.memoryId)) };
  db.transaction(() => {
    if (prev) db.run('update session_reports set verdict = ?, tool = ?, created_at = ? where id = ?', [JSON.stringify(verdict), r.tool, now.toISOString(), prev.id]);
    else db.run('insert into session_reports(id, member_id, project_id, session_key, tool, verdict, created_at) values (?, ?, ?, ?, ?, ?, ?)', [newId(), member.id, r.projectId, r.sessionKey, r.tool, JSON.stringify(verdict), now.toISOString()]);
    for (const id of verdict.avoided.filter((x) => !before.avoided.includes(x))) db.run('update memories set avoided_total = avoided_total + 1 where id = ?', [id]);
    for (const m of verdict.missed) {
      const mem = getMemory(db, m.memoryId)!;
      raiseEvent(db, { type: 'missed-recall', projectId: mem.projectId, memoryId: mem.id, payload: { at: m.at, errorText: m.errorText, files: m.files ?? [], task: m.task ?? '', sessionKey: r.sessionKey, tool: r.tool, reportedBy: member.id }, dedupeKey: `missed-recall:${mem.id}` }, now);
    }
    if (verdict.failThenFix && verdict.failThenFix.command !== before.failThenFix?.command) {
      notify(db, 'capture-reminder', { extraRecipients: [partyOf(member)], payload: { sessionKey: r.sessionKey, projectId: r.projectId, tool: r.tool, reportedBy: member.id, ...verdict.failThenFix } }, now);
    }
  })();
}
