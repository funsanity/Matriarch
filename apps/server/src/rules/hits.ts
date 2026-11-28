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

// ---- 误报与统计 ----

export interface RuleStats { hits: number; falsePositives: number; rate: number; since: string | null }

/** 当前规则开始生效的时间：从最新版本往回找，规则与当前相同的最早一个连续版本的创建时间。 */
export function ruleSince(db: Database, m: Memory): string | null {
  if (!m.checkRule) return null;
  const cur = JSON.stringify(m.checkRule);
  const rows = db.query('select snapshot, created_at from memory_versions where memory_id = ? order by version desc').all(m.id) as { snapshot: string; created_at: string }[];
  let since: string | null = null;
  for (const r of rows) {
    const rule = (JSON.parse(r.snapshot) as Memory).checkRule ?? null;
    if (JSON.stringify(rule) !== cur) break;
    since = r.created_at;
  }
  return since;
}

/** 当前规则生效以来的命中与误报统计（没有规则时全为 0）。 */
export function ruleStats(db: Database, m: Memory): RuleStats {
  if (!m.checkRule) return { hits: 0, falsePositives: 0, rate: 0, since: null };
  const since = ruleSince(db, m);
  const r = db.query('select count(*) n, coalesce(sum(false_positive), 0) fp from rule_hits where memory_id = ? and created_at >= ?').get(m.id, since ?? '') as { n: number; fp: number };
  return { hits: r.n, falsePositives: r.fp, rate: r.n ? r.fp / r.n : 0, since };
}

/** 误报多的规则：误报 ≥ fpMin 且误报率 > fpRate（设置 rules）。 */
export function isNoisyRule(stats: RuleStats, s: { fpMin: number; fpRate: number }): boolean {
  return stats.falsePositives >= s.fpMin && stats.rate > s.fpRate;
}

export function listRuleHits(db: Database, memoryId: Id): RuleHitRow[] {
  return (db.query('select * from rule_hits where memory_id = ? order by created_at desc limit 200').all(memoryId) as any[]).map(hitFromRow);
}

/** 项目里最近的规则命中（本地网页"规则命中"列表用），带记忆标题。 */
export function listProjectRuleHits(db: Database, projectId: Id, limit = 200): (RuleHitRow & { memoryTitle: string })[] {
  const rows = db.query(
    `select h.*, m.title from rule_hits h join memories m on m.id = h.memory_id
       where m.project_id = ? and m.status in ('active', 'pending') order by h.created_at desc limit ?`,
  ).all(projectId, limit) as any[];
  return rows.map((r) => ({ ...hitFromRow(r), memoryTitle: r.title }));
}

/** 标为误报；返回更新后的命中，不存在（或不属于该记忆）返回 null。 */
export function markFalsePositive(db: Database, memoryId: Id, hitId: Id): RuleHitRow | null {
  db.run('update rule_hits set false_positive = 1 where id = ? and memory_id = ?', [hitId, memoryId]);
  const r = db.query('select * from rule_hits where id = ? and memory_id = ?').get(hitId, memoryId);
  return r ? hitFromRow(r) : null;
}
