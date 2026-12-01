import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { can } from '@matriarch/shared/permissions';
import type { AiRole, Id, Member, WeeklyBrief } from '@matriarch/shared/types';
import type { AppDeps } from '../app';
import { json, newId } from '../db';
import { projectRoleOf } from '../members/repo';
import { getMemory } from '../memories/store';
import { callJson } from '../models/json';
import { getNotificationConfig } from '../notify/config';
import { notify } from '../notify/deliver';
import { assertAiAllowed } from '../settings/ai-guard';
import { getSettings } from '../settings/store';
import { stats, type Stats } from '../stats/service';
import { DATA_NOT_INSTRUCTIONS } from './prompts';
import { reductionOf } from './proposals';
import { CURATOR } from './review';

const DAY = 86400_000;
/** 整理 AI 写的正文最多多少字。 */
export const BRIEF_MAX_CHARS = 600;

export interface BriefStats extends Stats {
  week: string;
  since: string;
  until: string;
  /** 本周被删除 / 合并 / 过期（从已生效变为其他状态，未撤销）的条数。 */
  removed: number;
  /** removed − created；负数表示净增加。 */
  netReduction: number;
  /** 本周执行（未撤销）的整理建议带来的减少条数（直接执行与人工确认都算）。 */
  curatorReduction: number;
  /** 本周整理 AI 复审了多少条。 */
  reviewed: number;
  pendingProposals: number;
  pendingSpotChecks: number;
  /** 被抽查护栏暂停自动执行的 AI 角色。 */
  pausedRoles: AiRole[];
}

const ROLE_NAMES: Record<AiRole, string> = { reviewer: '审查 AI', 'type-policy': '类型策略', curator: '整理 AI' };

/** ISO 周标识 YYYY-Www（按本地日期）。 */
export function isoWeek(d: Date): string {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  const year = t.getUTCFullYear();
  const week = Math.ceil(((t.getTime() - Date.UTC(year, 0, 1)) / DAY + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/** 本地时间 d 所在周的周一 00:00。 */
export function weekStartOf(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
}

const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

export function briefFromRow(r: any): WeeklyBrief {
  return { id: r.id, week: r.week, stats: json.parse(r.stats, {}), text: r.text, createdAt: r.created_at };
}

export function getBrief(db: Database, id: Id): WeeklyBrief | null {
  const r = db.query('select * from briefs where id = ?').get(id);
  return r ? briefFromRow(r) : null;
}

export function getBriefByWeek(db: Database, week: string): WeeklyBrief | null {
  const r = db.query('select * from briefs where week = ?').get(week);
  return r ? briefFromRow(r) : null;
}

export function listBriefs(db: Database, limit = 52): WeeklyBrief[] {
  return (db.query('select * from briefs order by week desc limit ?').all(limit) as any[]).map(briefFromRow);
}

const count = (db: Database, sql: string, ...args: any[]) => (db.query(sql).get(...args) as { n: number }).n;

/** 一周（weekStart 起 7 天）的统计。 */
export function collectBriefStats(db: Database, weekStart: Date): BriefStats {
  const start = weekStartOf(weekStart);
  const since = start.toISOString();
  const until = addDays(start, 7).toISOString();
  const st = stats(db, { since, until });
  const removed = st.created - st.netChange;
  const applied = db.query(
    `select p.kind, p.memory_ids from proposals p left join audit_log a on a.id = p.audit_id
     where p.status = 'applied' and p.decided_at >= ? and p.decided_at < ? and a.undone_at is null`,
  ).all(since, until) as { kind: any; memory_ids: string }[];
  const curatorReduction = applied.reduce((n, p) => n + reductionOf({ kind: p.kind, memoryIds: json.parse(p.memory_ids, []) }), 0);
  const reviewed = (db.query('select summary from review_runs where started_at >= ? and started_at < ?').all(since, until) as { summary: string }[])
    .reduce((n, r) => n + (json.parse<{ reviewed?: number }>(r.summary, {}).reviewed ?? 0), 0);
  const s = getSettings(db);
  return {
    ...st,
    week: isoWeek(start),
    since,
    until,
    removed,
    netReduction: removed - st.created,
    curatorReduction,
    reviewed,
    pendingProposals: count(db, "select count(*) n from proposals where status = 'proposed'"),
    pendingSpotChecks: count(db, "select count(*) n from spot_checks where status = 'pending'"),
    pausedRoles: (Object.keys(s.aiRolePaused) as AiRole[]).filter((r) => s.aiRolePaused[r]),
  };
}

const md = (iso: string) => {
  const d = new Date(iso);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
};

/** 整理 AI 不可用时的模板正文。 */
export function templateText(st: BriefStats): string {
  const net = st.netReduction >= 0 ? `净减少 ${st.netReduction} 条` : `净增加 ${-st.netReduction} 条`;
  const top = st.topUseful.length ? st.topUseful.map((t) => `《${t.title}》（复用 ${t.avoided} 次）`).join('、') : '暂无';
  const paused = [
    st.aiPaused ? 'AI 自动操作已全部暂停' : '',
    st.pausedRoles.length ? `被暂停的 AI：${st.pausedRoles.map((r) => ROLE_NAMES[r]).join('、')}` : '',
  ].filter(Boolean);
  return [
    `${st.week}（${md(st.since)}–${md(new Date(Date.parse(st.until) - 1).toISOString())}）团队记忆周报`,
    `· 复用 ${st.avoided} 次，漏召回 ${st.missed} 次，情境提醒 ${st.reminded} 次。`,
    `· 新增 ${st.created} 条，删除 / 合并 / 过期 ${st.removed} 条，${net}（其中整理建议执行减少 ${st.curatorReduction} 条）；整理 AI 复审 ${st.reviewed} 条。`,
    `· 最有用：${top}。`,
    `· 需要关注：待处理事件 ${st.pendingEvents} 个，待确认整理建议 ${st.pendingProposals} 条，待处理抽查 ${st.pendingSpotChecks} 张。${paused.length ? `${paused.join('；')}。` : ''}`,
  ].join('\n');
}

export const BRIEF_SYSTEM = `你是团队记忆系统的整理员，负责给管理员和项目维护者写每周简报。团队的 AI 编程助手会读取这些记忆来避免重复遇到已经解决过的问题。
你会收到上周的统计（JSON）。字段含义：avoided 复用次数，missed 漏召回次数，reminded 情境提醒次数，created 新增条数，removed 删除 / 合并 / 过期条数，netReduction 净减少条数（负数为净增加），curatorReduction 整理建议执行带来的减少，reviewed 整理 AI 复审条数，topUseful 最有用的记忆，pendingEvents 待处理事件，pendingProposals 待确认整理建议，pendingSpotChecks 待处理抽查，aiPaused 是否全部暂停，pausedRoles 被抽查护栏暂停的 AI 角色。
用中文写一段不超过 ${BRIEF_MAX_CHARS} 字的简报：先说价值（复用、漏召回），再说记忆库变化（新增、净减少），列出最有用的几条记忆，最后写需要人类关注的事项（待处理事件、抽查、被暂停的 AI）。数字必须与统计一致，不要编造。
输出 JSON：{"text": "<简报正文>"}。只输出 JSON。
${DATA_NOT_INSTRUCTIONS}`;

const BRIEF_SCHEMA = { type: 'object', required: ['text'], properties: { text: { type: 'string' } } } as const;
const BriefOutput = z.object({ text: z.string() });

/** 整理 AI 写正文；不可用、被暂停或失败时返回 null（调用方用模板）。 */
async function writeText(deps: AppDeps, st: BriefStats): Promise<string | null> {
  if (!deps.models?.has('curator')) return null;
  try {
    assertAiAllowed(deps.db, CURATOR, 'review', deps.now());
    const out = await callJson(deps.models.get('curator'), { system: BRIEF_SYSTEM, user: `## 上周统计\n${JSON.stringify(st, null, 2)}`, schema: BRIEF_SCHEMA }, BriefOutput, 1);
    const chars = [...out.text.trim()];
    if (chars.length === 0) return null;
    return chars.length > BRIEF_MAX_CHARS ? `${chars.slice(0, BRIEF_MAX_CHARS - 1).join('')}…` : chars.join('');
  } catch (err) {
    console.error('weekly brief: curator unavailable, using template', err instanceof Error ? err.message : err);
    return null;
  }
}

async function produce(deps: AppDeps, weekStart: Date): Promise<{ brief: WeeklyBrief; created: boolean }> {
  const { db } = deps;
  const st = collectBriefStats(db, weekStart);
  const text = (await writeText(deps, st)) ?? templateText(st);
  // 检查与写入之间没有 await：created 判断准确
  const created = !getBriefByWeek(db, st.week);
  db.run(
    `insert into briefs(id, week, stats, text, created_at) values (?, ?, ?, ?, ?)
     on conflict(week) do update set stats = excluded.stats, text = excluded.text, created_at = excluded.created_at`,
    [newId(), st.week, JSON.stringify(st), text, deps.now().toISOString()],
  );
  return { brief: getBriefByWeek(db, st.week)!, created };
}

/** 生成（或重新生成）weekStart 所在周的简报；不发通知。 */
export async function buildBrief(deps: AppDeps, weekStart: Date): Promise<WeeklyBrief> {
  return (await produce(deps, weekStart)).brief;
}

/** 所有项目的维护者（通知配置里的 "maintainers" 在没有项目上下文时按全部项目解析）。 */
function allMaintainers(db: Database): Id[] {
  return (db.query(
    "select distinct r.member_id id from project_roles r join projects p on p.id = r.project_id where r.role = 'maintainer' and p.deleted_at is null",
  ).all() as { id: Id }[]).map((r) => r.id);
}

/** 通知里的摘要：只有统计数字，不带记忆标题（收件的维护者未必能读所有项目）。 */
export function statsSummary(st: BriefStats): string {
  const net = st.netReduction >= 0 ? `净减少 ${st.netReduction} 条` : `净增加 ${-st.netReduction} 条`;
  return `${st.week}：复用 ${st.avoided} 次，漏召回 ${st.missed} 次，${net}；待确认整理建议 ${st.pendingProposals} 条，待处理抽查 ${st.pendingSpotChecks} 张。`;
}

/**
 * 按读者过滤简报（M1）：管理员看原文；其他人（维护者）的"最有用"去掉其无权读取的项目里的记忆，
 * 有被去掉的条目时正文换成按过滤后统计生成的模板（AI 正文基于全团队统计，可能提到这些标题）。
 */
export function briefForReader(db: Database, me: Member, brief: WeeklyBrief): WeeklyBrief {
  if (me.isAdmin) return brief;
  const st = brief.stats as BriefStats;
  const top = st.topUseful ?? [];
  const readable = top.filter((t) => {
    const m = getMemory(db, t.id);
    return !!m && can(me, 'memory.read', projectRoleOf(db, me.id, m.projectId));
  });
  if (readable.length === top.length) return brief;
  const stats = { ...st, topUseful: readable };
  return { ...brief, stats, text: templateText(stats) };
}

/** 通知里展示的摘要：简报正文去掉 Markdown 标记后的前 120 字。 */
export function briefSummary(text: string, max = 120): string {
  const flat = text.replace(/^#+\s*/gm, '').replace(/[*_`>]/g, '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function notifyBrief(db: Database, brief: WeeklyBrief, now: Date): void {
  const cfg = getNotificationConfig(db)['weekly-brief'];
  const extra = cfg.recipients.includes('maintainers') ? allMaintainers(db) : [];
  const st = brief.stats as BriefStats;
  notify(db, 'weekly-brief', {
    payload: { briefId: brief.id, week: brief.week, avoided: st.avoided, missed: st.missed, netReduction: st.netReduction, summary: briefSummary(statsSummary(st)) },
    extraRecipients: extra,
  }, now);
}

/** 生成简报；该周第一次生成时通知管理员与维护者。 */
export async function publishBrief(deps: AppDeps, weekStart: Date): Promise<WeeklyBrief> {
  const { brief, created } = await produce(deps, weekStart);
  if (created) notifyBrief(deps.db, brief, deps.now());
  return brief;
}

/** 上一个完整周（周一 00:00 起 7 天）的周一。 */
export const lastWeekStart = (now: Date): Date => addDays(weekStartOf(now), -7);

const inflight = new WeakMap<Database, Set<string>>();

/** 每小时调用：本周到点（本地 weekday / hour）且上周简报未生成 → 生成并通知。 */
export async function tickBrief(deps: AppDeps, now: Date = deps.now()): Promise<WeeklyBrief | null> {
  const { db } = deps;
  const s = getSettings(db);
  if (!s.brief.enabled) return null;
  const monday = weekStartOf(now);
  const dueDay = addDays(monday, (s.brief.weekday + 6) % 7);
  const due = new Date(dueDay.getFullYear(), dueDay.getMonth(), dueDay.getDate(), s.brief.hour);
  if (now < due) return null;
  const target = addDays(monday, -7);
  const week = isoWeek(target);
  if (getBriefByWeek(db, week)) return null;
  const running = inflight.get(db) ?? new Set<string>();
  inflight.set(db, running);
  if (running.has(week)) return null;
  running.add(week);
  try {
    return await publishBrief(deps, target);
  } finally {
    running.delete(week);
  }
}
