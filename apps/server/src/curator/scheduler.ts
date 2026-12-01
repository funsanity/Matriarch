import type { Database } from 'bun:sqlite';
import type { Id, Member, ReviewRun, ReviewScope } from '@matriarch/shared/types';
import type { AppDeps } from '../app';
import { getTypeByName } from '../catalog/types';
import { HttpError } from '../http/errors';
import { getMemory } from '../memories/store';
import { isNoisyRule, ruleStats } from '../rules/hits';
import { getSettings, type Settings } from '../settings/store';
import { BATCH, modelCallsFor, reviewMemories } from './review';
import { createRun, finishRun } from './runs';

const DAY = 86400_000;

function noisyRule(db: Database, id: Id, s: Settings): boolean {
  const m = getMemory(db, id);
  return !!m?.checkRule && isNoisyRule(ruleStats(db, m), s.rules);
}

/** 手动复审圈定的记忆（active / pending），低分在前；ids 优先。 */
export function scopeIds(db: Database, scope: ReviewScope): Id[] {
  if (scope.ids?.length) {
    const rows = db.query(`select id from memories where id in (${scope.ids.map(() => '?').join(',')}) and status in ('active', 'pending')`).all(...scope.ids) as { id: Id }[];
    const ok = new Set(rows.map((r) => r.id));
    return scope.ids.filter((id) => ok.has(id));
  }
  const where = ["status = 'active'"];
  const args: any[] = [];
  if (scope.projectId) { where.push('project_id = ?'); args.push(scope.projectId); }
  if (scope.typeId) { where.push('type_id = ?'); args.push(scope.typeId); }
  if (scope.healthBelow !== undefined) { where.push('health is not null and health < ?'); args.push(scope.healthBelow); }
  return (db.query(`select id from memories where ${where.join(' and ')} order by coalesce(health, 101) asc, updated_at asc`).all(...args) as { id: Id }[]).map((r) => r.id);
}

export function estimateRun(db: Database, scope: ReviewScope): { count: number; modelCalls: number } {
  const count = Math.min(scopeIds(db, scope).length, getSettings(db).aiLimits.perRun);
  return { count, modelCalls: modelCallsFor(count) };
}

function errorText(err: unknown): string {
  if (err instanceof HttpError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/** 执行一次运行（已创建的 run），失败时记录错误。 */
export async function executeRun(deps: AppDeps, run: ReviewRun, ids: Id[]): Promise<ReviewRun> {
  try {
    const summary = await reviewMemories(deps, ids, run);
    return finishRun(deps.db, run.id, summary, deps.now());
  } catch (err) {
    return finishRun(deps.db, run.id, run.summary, deps.now(), errorText(err));
  }
}

/** 手动复审：单次最多 aiLimits.perRun 条；返回已创建（运行中）的 run 与执行它的 Promise。 */
export function startManualRun(deps: AppDeps, actor: Member, scope: ReviewScope): { run: ReviewRun; done: Promise<ReviewRun> } {
  const ids = scopeIds(deps.db, scope).slice(0, getSettings(deps.db).aiLimits.perRun);
  const run = createRun(deps.db, 'manual', scope, actor.id, modelCallsFor(ids.length), deps.now());
  return { run, done: executeRun(deps, run, ids) };
}

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

/** 今天（本地时间）定时复审已审了多少条。 */
function reviewedToday(db: Database, now: Date): number {
  const rows = db.query("select summary from review_runs where kind = 'scheduled' and started_at >= ?").all(startOfDay(now).toISOString()) as { summary: string }[];
  return rows.reduce((n, r) => n + (JSON.parse(r.summary).reviewed ?? 0), 0);
}

/**
 * 定时复审挑选：只审"有变化 / 健康分低 / 上次复审后有反馈 / 长期未用"的已生效记忆；
 * 7 天内复审过的低分记忆不重复审（除非之后有新变化或反馈）；团队标准排在最后；不超过当日剩余额度。
 */
export function selectScheduled(db: Database, s: Settings, now: Date): Id[] {
  const quota = Math.max(0, s.reviewSchedule.dailyQuota - reviewedToday(db, now));
  if (quota === 0) return [];
  const projects = s.reviewSchedule.projectIds;
  const where = ["m.status = 'active'"];
  const args: any[] = [];
  if (projects.length) { where.push(`m.project_id in (${projects.map(() => '?').join(',')})`); args.push(...projects); }
  const rows = db.query(
    `select m.id, m.type_id, m.health, m.updated_at, m.reviewed_at, m.check_rule is not null has_rule,
       (select max(f.created_at) from feedback f where f.memory_id = m.id) last_feedback,
       lr.last_read
     from memories m
     left join (select j.value id, max(r.at) last_read from read_logs r, json_each(r.memory_ids) j group by j.value) lr on lr.id = m.id
     where ${where.join(' and ')}`,
  ).all(...args) as { id: Id; has_rule: number; type_id: Id; health: number | null; updated_at: string; reviewed_at: string | null; last_feedback: string | null; last_read: string | null }[];
  const std = getTypeByName(db, '团队标准')?.id;
  const nowIso = now.toISOString();
  const staleBefore = new Date(now.getTime() - s.health.staleDays * DAY).toISOString();
  const recent = new Date(now.getTime() - 7 * DAY).toISOString();
  const picked: { id: Id; rank: number; std: boolean }[] = [];
  for (const r of rows) {
    const reviewed = r.reviewed_at;
    const changed = !reviewed || r.updated_at > reviewed;
    const feedback = !!r.last_feedback && (!reviewed || r.last_feedback > reviewed);
    const low = r.health !== null && r.health < s.health.reviewBelow && (!reviewed || reviewed < recent);
    const unused = (r.last_read ?? r.updated_at) < staleBefore && (!reviewed || reviewed < recent);
    // 三期：检查规则误报多 → 进入复审候选（7 天内复审过的不重复）
    const noisy = !!r.has_rule && (!reviewed || reviewed < recent) && noisyRule(db, r.id, s);
    if (!(changed || feedback || low || unused || noisy) || (reviewed && reviewed > nowIso)) continue;
    const rank = feedback || noisy ? 0 : low ? 1 : changed ? 2 : 3;
    picked.push({ id: r.id, rank: rank * 1000 + (r.health ?? 100), std: r.type_id === std });
  }
  picked.sort((a, b) => Number(a.std) - Number(b.std) || a.rank - b.rank);
  return picked.slice(0, quota).map((p) => p.id);
}

/** 到点（本地时间 hour 之后）且今天还没跑过 → 跑一次定时复审。 */
export async function tickScheduler(deps: AppDeps, now: Date = deps.now()): Promise<ReviewRun | null> {
  const { db } = deps;
  const s = getSettings(db);
  if (!s.reviewSchedule.enabled || now.getHours() < s.reviewSchedule.hour) return null;
  const ran = db.query("select 1 from review_runs where kind = 'scheduled' and started_at >= ?").get(startOfDay(now).toISOString());
  if (ran) return null;
  const ids = selectScheduled(db, s, now);
  const run = createRun(db, 'scheduled', { reason: '定时复审' }, null, modelCallsFor(ids.length), now);
  if (ids.length === 0) return finishRun(db, run.id, run.summary, now);
  return executeRun(deps, run, ids);
}

export { BATCH };
