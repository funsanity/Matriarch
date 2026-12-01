import type { Database } from 'bun:sqlite';
import type { Id } from '@matriarch/shared/types';
import type { AppDeps } from '../app';
import { HttpError } from '../http/errors';
import { getMemory } from '../memories/store';
import { getSettings } from '../settings/store';
import { relearnRun } from './relearn';
import { reviewMemories } from './review';
import { createRun, finishRun, getRun } from './runs';

const queuedListeners = new WeakMap<Database, (() => void)[]>();

/** 有新的触发型复审排队时回调（服务端进程据此立即处理）。 */
export function onTriggerQueued(db: Database, fn: () => void): void {
  queuedListeners.set(db, [...(queuedListeners.get(db) ?? []), fn]);
}

/** 运行中超过这么久仍未结束的触发视为已死（进程崩溃等），不再参与去重。 */
export const DEAD_RUNNING_MS = 30 * 60_000;

/**
 * 启动恢复（服务启动时调用）：上次进程留下的 running 运行——触发型回到 queued 重新处理，
 * 其他种类（手动 / 定时 / 指令）标为 failed「服务重启中断」。返回处理条数。
 */
export function recoverRuns(db: Database, now: Date = new Date()): number {
  const requeued = db.run("update review_runs set status = 'queued' where status = 'running' and kind = 'trigger'").changes;
  const failed = db.run("update review_runs set status = 'failed', error = '服务重启中断', finished_at = ? where status = 'running' and kind <> 'trigger'", [now.toISOString()]).changes;
  return requeued + failed;
}

/**
 * 排一次触发型复审（"错误"反馈、证据失效、依赖版本不符）。
 * 同一记忆已有排队中 / 运行中的触发 → 不重复排队（排队中的把原因追加进去），返回 null。
 * 运行中超过 DEAD_RUNNING_MS 的视为已死：标为 failed，不参与去重。
 * `opts.relearnEventId`：漏召回改写（来自 missed-recall 事件），与普通复审分开去重。
 */
export function enqueueTrigger(db: Database, memoryId: Id, reason: string, now: Date = new Date(), opts: { relearnEventId?: Id } = {}): Id | null {
  const m = getMemory(db, memoryId);
  if (!m || (m.status !== 'active' && m.status !== 'pending')) return null;
  const relearn = !!opts.relearnEventId;
  const deadBefore = new Date(now.getTime() - DEAD_RUNNING_MS).toISOString();
  db.run(
    "update review_runs set status = 'failed', error = '运行超时（超过 30 分钟未结束）', finished_at = ? where kind = 'trigger' and memory_id = ? and status = 'running' and started_at < ?",
    [now.toISOString(), memoryId, deadBefore],
  );
  const open = db.query(
    `select id, status, scope from review_runs where kind = 'trigger' and memory_id = ? and status in ('queued', 'running')
       and (json_extract(scope, '$.relearn') is not null) = ?`,
  ).get(memoryId, relearn ? 1 : 0) as { id: Id; status: string; scope: string } | null;
  if (open) {
    if (open.status === 'queued' && !relearn) {
      const scope = JSON.parse(open.scope);
      if (!String(scope.reason ?? '').includes(reason)) {
        scope.reason = [scope.reason, reason].filter(Boolean).join('；');
        db.run('update review_runs set scope = ? where id = ?', [JSON.stringify(scope), open.id]);
      }
    }
    return null;
  }
  const scope = { projectId: m.projectId, ids: [memoryId], reason, ...(relearn ? { relearn: { eventId: opts.relearnEventId! } } : {}) };
  const run = createRun(db, 'trigger', scope, null, 1, now, { status: 'queued', memoryId });
  for (const fn of queuedListeners.get(db) ?? []) {
    try { fn(); } catch (err) { console.error('trigger listener failed', err); }
  }
  return run.id;
}

/** 由事件得出触发原因（不触发则 null）。 */
export function triggerReason(type: string, payload: any): string | null {
  if (type === 'evidence-invalid') {
    const files = payload?.missing ?? payload?.paths ?? (payload?.path ? [payload.path] : []);
    return `证据失效${Array.isArray(files) && files.length ? `：${files.join('、')}` : ''}`;
  }
  if (type === 'version-mismatch') {
    const p = payload ?? {};
    const what = p.reason === 'upgrade' ? '依赖升级后版本不符' : '依赖版本不符';
    return p.pkg ? `${what}：${p.pkg} ${p.from ?? '?'} → ${p.to ?? p.installed ?? '?'}（记忆适用 ${p.range ?? '?'}）` : what;
  }
  if (type === 'pit-recurred') return `问题复现：${payload?.file ?? '?'}:${payload?.line ?? '?'}`;
  return null;
}

/** 漏召回改写的原因（显示在复审运行里）。 */
export function relearnReason(payload: any): string {
  const first = String(payload?.errorText ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return `漏召回${first ? `：${first.slice(0, 120)}` : ''}`;
}

let draining: Promise<number> | null = null;

/** 依次处理排队中的触发型复审（含漏召回改写）；AI 暂停 / 未配置整理模型时停下，保持排队。返回处理条数。 */
export function drainTriggers(deps: AppDeps): Promise<number> {
  if (draining) return draining;
  const p = (async () => {
    let n = 0;
    try {
      for (;;) {
        if (getSettings(deps.db).aiPaused || !deps.models?.has('curator')) return n;
        const row = deps.db.query("select id from review_runs where kind = 'trigger' and status = 'queued' order by started_at, id limit 1").get() as { id: Id } | null;
        if (!row) return n;
        // started_at 记为开始运行的时刻（去重据此判断运行是否已死）
        deps.db.run("update review_runs set status = 'running', started_at = ? where id = ?", [deps.now().toISOString(), row.id]);
        const run = getRun(deps.db, row.id)!;
        try {
          const summary = run.scope.relearn ? await relearnRun(deps, run) : await reviewMemories(deps, run.scope.ids ?? [], run);
          finishRun(deps.db, run.id, summary, deps.now());
          n++;
        } catch (err) {
          if (err instanceof HttpError && err.status === 423) {
            deps.db.run("update review_runs set status = 'queued' where id = ?", [run.id]);
            return n;
          }
          finishRun(deps.db, run.id, run.summary, deps.now(), err instanceof Error ? err.message : String(err));
        }
      }
    } catch (err) {
      console.error('drain review triggers failed', err);
      return 0;
    }
  })();
  draining = p;
  // 注意：异步函数可能同步走完，必须在赋值之后再清除
  p.finally(() => {
    if (draining === p) draining = null;
  });
  return p;
}
