import type { Database } from 'bun:sqlite';
import type { Id, Member, Memory } from '@matriarch/shared/types';
import { EXCERPT_MAX, sameSpot } from '@matriarch/shared/check-rule';
import { newId } from '../db';
import { notifyPitRecurred, raiseEvent } from '../events/service';

/** 一个 pit-recurred 事件里最多累加的位置数（之后只计数）。 */
export const RECUR_LOCATIONS_MAX = 100;

export interface RuleHitRow {
  id: Id;
  memoryId: Id;
  memberId: Id;
  file: string;
  line: number;
  excerpt: string;
  /** 人类确认的误报：计入误报统计、抑制上报、导出给 CI。 */
  falsePositive: boolean;
  /** Agent 认为是误报，待人确认（不计入任何统计、不抑制上报）。 */
  falsePositiveSuggested: boolean;
  createdAt: string;
}

export function hitFromRow(r: any): RuleHitRow {
  return {
    id: r.id, memoryId: r.memory_id, memberId: r.member_id, file: r.file, line: r.line, excerpt: r.excerpt,
    falsePositive: r.false_positive === 1, falsePositiveSuggested: r.false_positive !== 1 && r.fp_suggested === 1, createdAt: r.created_at,
  };
}

export type ReportStatus = 'recorded' | 'duplicate' | 'false-positive' | 'no-rule';

/** 同一处（同记忆、同文件、规范化摘录相同；没有摘录时按行号）是否已被人类确认为误报。 */
export function isMarkedFalsePositive(db: Database, memoryId: Id, file: string, line: number, excerpt: string): boolean {
  const rows = db.query('select file, line, excerpt from rule_hits where memory_id = ? and file = ? and false_positive = 1').all(memoryId, file) as { file: string; line: number; excerpt: string }[];
  return rows.some((r) => sameSpot(r, { file, line, excerpt }));
}

export interface RecurLocation { file: string; line: number; excerpt: string; hitId: Id; reportedBy: Id; at: string }

/**
 * 客户端上报的问题复现（规则命中）：
 * - 记忆没有规则（客户端索引过时）→ no-rule，不记录；
 * - 同一处已被人类确认为误报 → false-positive，不再记录（Agent 的误报建议不抑制）；
 * - 否则记录命中。每条记忆同时只有一个打开的 pit-recurred 事件（dedupeKey `pit-recurred:<记忆 id>`）：
 *   没有 → 新建事件（触发复审、通知作者与维护者）；已有且这处已在事件里 → duplicate；
 *   已有且是新位置 → 累加进事件 payload.locations，通知（同一记忆每人 24 小时最多一条），不再排复审。
 */
export function reportRuleHit(db: Database, member: Member, m: Memory, hit: { file: string; line: number; excerpt: string }, now: Date): { status: ReportStatus; hitId: Id | null } {
  if (!m.checkRule) return { status: 'no-rule', hitId: null };
  const excerpt = hit.excerpt.trim().slice(0, EXCERPT_MAX);
  if (isMarkedFalsePositive(db, m.id, hit.file, hit.line, excerpt)) return { status: 'false-positive', hitId: null };
  return db.transaction(() => {
    const row = db.query(
      `insert into rule_hits(id, memory_id, member_id, file, line, excerpt, created_at) values (?, ?, ?, ?, ?, ?, ?)
         on conflict(memory_id, member_id, file, line, excerpt) do update set created_at = excluded.created_at
         returning id`,
    ).get(newId(), m.id, member.id, hit.file, hit.line, excerpt, now.toISOString()) as { id: Id };
    const loc: RecurLocation = { file: hit.file, line: hit.line, excerpt, hitId: row.id, reportedBy: member.id, at: now.toISOString() };
    const dedupeKey = `pit-recurred:${m.id}`;
    const open = db.query("select id, payload from events where dedupe_key = ? and status = 'open'").get(dedupeKey) as { id: Id; payload: string } | null;
    if (!open) {
      raiseEvent(db, { type: 'pit-recurred', projectId: m.projectId, memoryId: m.id, payload: { file: hit.file, line: hit.line, excerpt, hitId: row.id, reportedBy: member.id, locations: [loc], count: 1 }, dedupeKey }, now);
      return { status: 'recorded' as const, hitId: row.id };
    }
    const payload = JSON.parse(open.payload) as { locations?: RecurLocation[]; count?: number };
    const locations = Array.isArray(payload.locations) ? payload.locations : [];
    if (locations.some((l) => sameSpot(l, loc))) return { status: 'duplicate' as const, hitId: row.id };
    if (locations.length < RECUR_LOCATIONS_MAX) locations.push(loc);
    const next = { ...payload, locations, count: (payload.count ?? locations.length - 1) + 1 };
    db.run('update events set payload = ? where id = ?', [JSON.stringify(next), open.id]);
    notifyPitRecurred(db, m, loc, now);
    return { status: 'recorded' as const, hitId: row.id };
  })();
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
  const r = db.query('select count(*) n, coalesce(sum(false_positive = 1), 0) fp from rule_hits where memory_id = ? and created_at >= ?').get(m.id, since ?? '') as { n: number; fp: number };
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

/**
 * 标误报：人类标记即确认（false_positive = 1）；Agent 标记只记为"待人确认"的建议（fp_suggested = 1），
 * 已确认的不会被 Agent 改回。返回更新后的命中，不存在（或不属于该记忆）返回 null。
 */
export function markFalsePositive(db: Database, memoryId: Id, hitId: Id, by: Pick<Member, 'id' | 'kind'>): RuleHitRow | null {
  if (by.kind === 'human') db.run('update rule_hits set false_positive = 1, fp_marked_by = ? where id = ? and memory_id = ?', [by.id, hitId, memoryId]);
  else db.run('update rule_hits set fp_suggested = 1, fp_marked_by = ? where id = ? and memory_id = ? and false_positive = 0', [by.id, hitId, memoryId]);
  const r = db.query('select * from rule_hits where id = ? and memory_id = ?').get(hitId, memoryId);
  return r ? hitFromRow(r) : null;
}

/** 项目里人类确认过的误报位置（按 记忆 + 同一处 去重），供 `matriarch rules export` 与 `matriarch check` 使用。 */
export function listConfirmedFalsePositives(db: Database, projectId: Id): { memoryId: Id; file: string; line: number; excerpt: string }[] {
  const rows = db.query(
    `select h.memory_id, h.file, h.line, h.excerpt from rule_hits h join memories m on m.id = h.memory_id
       where m.project_id = ? and m.status in ('active', 'pending') and h.false_positive = 1 order by h.created_at, h.id`,
  ).all(projectId) as any[];
  const out: { memoryId: Id; file: string; line: number; excerpt: string }[] = [];
  for (const r of rows) {
    const x = { memoryId: r.memory_id as Id, file: r.file as string, line: r.line as number, excerpt: r.excerpt as string };
    if (!out.some((o) => o.memoryId === x.memoryId && sameSpot(o, x))) out.push(x);
  }
  return out;
}
