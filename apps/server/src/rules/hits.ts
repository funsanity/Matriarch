import type { Database } from 'bun:sqlite';
import type { Id, Member, Memory } from '@matriarch/shared/types';
import { EXCERPT_MAX } from '@matriarch/shared/check-rule';
import { newId } from '../db';
import { raiseEvent } from '../events/service';

/** 同一记忆 + 文件的复发 24 小时内只记一次事件、只触发一次复审。 */
export const RECUR_DEDUPE_MS = 24 * 3600_000;

export interface RuleHitRow {
  id: Id;
  memoryId: Id;
  memberId: Id;
  file: string;
  line: number;
  excerpt: string;
  falsePositive: boolean;
  createdAt: string;
}

export function hitFromRow(r: any): RuleHitRow {
  return { id: r.id, memoryId: r.memory_id, memberId: r.member_id, file: r.file, line: r.line, excerpt: r.excerpt, falsePositive: !!r.false_positive, createdAt: r.created_at };
}

export type ReportStatus = 'recorded' | 'duplicate' | 'false-positive' | 'no-rule';

/** 同一位置（同记忆、同文件，行号或摘录相同）是否已被标为误报。 */
export function isMarkedFalsePositive(db: Database, memoryId: Id, file: string, line: number, excerpt: string): boolean {
  return !!db.query('select 1 from rule_hits where memory_id = ? and file = ? and false_positive = 1 and (line = ? or (excerpt = ? and excerpt != \'\'))').get(memoryId, file, line, excerpt);
}

/**
 * 员工端上报的坑复发（规则命中）：
 * - 记忆没有规则（员工端索引过时）→ no-rule，不记录；
 * - 同一位置已被标为误报 → false-positive，不再记录；
 * - 同一记忆 + 文件 24 小时内已有命中 → 只记这条命中，不重复记事件 / 触发复审（duplicate）；
 * - 否则记录命中并记 pit-recurred 事件（事件触发复审并通知作者与维护者）。
 */
export function reportRuleHit(db: Database, member: Member, m: Memory, hit: { file: string; line: number; excerpt: string }, now: Date): { status: ReportStatus; hitId: Id | null } {
  if (!m.checkRule) return { status: 'no-rule', hitId: null };
  const excerpt = hit.excerpt.trim().slice(0, EXCERPT_MAX);
  if (isMarkedFalsePositive(db, m.id, hit.file, hit.line, excerpt)) return { status: 'false-positive', hitId: null };
  const since = new Date(now.getTime() - RECUR_DEDUPE_MS).toISOString();
  const recent = !!db.query('select 1 from rule_hits where memory_id = ? and file = ? and created_at > ?').get(m.id, hit.file, since);
  const row = db.query(
    `insert into rule_hits(id, memory_id, member_id, file, line, excerpt, created_at) values (?, ?, ?, ?, ?, ?, ?)
       on conflict(memory_id, member_id, file, line) do update set excerpt = excluded.excerpt, created_at = excluded.created_at
       returning id`,
  ).get(newId(), m.id, member.id, hit.file, hit.line, excerpt, now.toISOString()) as { id: Id };
  if (recent) return { status: 'duplicate', hitId: row.id };
  raiseEvent(db, { type: 'pit-recurred', projectId: m.projectId, memoryId: m.id, payload: { file: hit.file, line: hit.line, excerpt, hitId: row.id, reportedBy: member.id } }, now);
  return { status: 'recorded', hitId: row.id };
}
