import type { Database } from 'bun:sqlite';
import type { Id, Member } from '@matriarch/shared/types';
import { isVerificationMissing } from '@matriarch/shared/verification';
import type { AppDeps } from '../app';
import { newId } from '../db';
import { raiseEvent } from '../events/service';
import { HttpError } from '../http/errors';
import { getMember } from '../members/repo';
import { dailyCount } from '../settings/ai-guard';
import { getSettings } from '../settings/store';
import { deleteDraft, generateDraft, type CaptureInput } from './generate';
import { shareDraft, type ShareOutcome } from './route';

export type CaptureOutcome = ShareOutcome | { kind: 'not-worth'; reason: string } | { kind: 'queued' };

function enqueue(db: Database, author: Member, input: CaptureInput, now: Date): CaptureOutcome {
  db.run('insert into capture_queue(id, author_id, project_id, payload, created_at) values (?, ?, ?, ?, ?)', [newId(), author.id, input.projectId, JSON.stringify(input), now.toISOString()]);
  return { kind: 'queued' };
}

const isPaused = (err: unknown) => err instanceof HttpError && err.status === 423;

/** 生成 + 共享一次完成（Agent /capture、CI）。AI 暂停或达到每日上限时入队。 */
export async function runCapture(deps: AppDeps, author: Member, input: CaptureInput, opts: { queueIfPaused?: boolean } = {}): Promise<CaptureOutcome> {
  const queueIfPaused = opts.queueIfPaused ?? true;
  if (queueIfPaused && getSettings(deps.db).aiPaused) return enqueue(deps.db, author, input, deps.now());
  let draft;
  try {
    draft = await generateDraft(deps, author, input);
  } catch (err) {
    if (queueIfPaused && isPaused(err)) return enqueue(deps.db, author, input, deps.now());
    throw err;
  }
  if (!draft.worth || !draft.candidate) {
    deleteDraft(deps.db, draft.id);
    return { kind: 'not-worth', reason: draft.reasonIfNot ?? '' };
  }
  // Agent 直接提交没有预览环节：验证结果缺失即不记录（人类在预览中可补充）
  if (isVerificationMissing(draft.candidate.body.verification)) {
    deleteDraft(deps.db, draft.id);
    return { kind: 'not-worth', reason: 'NOT_VERIFIED' };
  }
  return shareDraft(deps, author, draft.id, {});
}

const draining = new WeakSet<Database>();

/** 处理排队的提交；再次暂停时停下，失败的标记 failed 并生成"流水线失败"事件。 */
export async function drainQueue(deps: AppDeps): Promise<number> {
  const { db } = deps;
  if (draining.has(db)) return 0;
  draining.add(db);
  let done = 0;
  try {
    db.run("update capture_queue set status = 'queued' where status = 'processing'");
    for (;;) {
      if (getSettings(db).aiPaused) break;
      const row = db.query("select * from capture_queue where status = 'queued' order by created_at, rowid limit 1").get() as
        | { id: Id; author_id: Id; project_id: Id; payload: string }
        | null;
      if (!row) break;
      db.run("update capture_queue set status = 'processing' where id = ?", [row.id]);
      const author = getMember(db, row.author_id);
      try {
        if (!author || author.disabled) throw new Error('作者不存在或已停用');
        await runCapture(deps, author, JSON.parse(row.payload) as CaptureInput, { queueIfPaused: false });
        db.run('delete from capture_queue where id = ?', [row.id]);
        done++;
      } catch (err) {
        if (isPaused(err)) {
          db.run("update capture_queue set status = 'queued' where id = ?", [row.id]);
          break;
        }
        db.run("update capture_queue set status = 'failed' where id = ?", [row.id]);
        raiseEvent(db, { type: 'pipeline-failed', projectId: row.project_id, payload: { stage: 'queue', queueId: row.id, message: err instanceof Error ? err.message : String(err) } }, deps.now());
      }
    }
  } finally {
    draining.delete(db);
  }
  return done;
}

/**
 * 每小时任务：有排队的捕获、AI 未暂停、且生成 / 审查今日仍有额度时继续处理。
 * 因每日额度用尽而排队的捕获在额度恢复（次日）后由此自动处理；额度仍用尽时不调用模型。
 */
export async function resumeQueue(deps: AppDeps): Promise<number> {
  const { db } = deps;
  const pending = (db.query("select count(*) n from capture_queue where status in ('queued', 'processing')").get() as { n: number }).n;
  if (pending === 0) return 0;
  const settings = getSettings(db);
  if (settings.aiPaused) return 0;
  const now = deps.now();
  if (['generator', 'reviewer'].some((role) => dailyCount(db, `ai:${role}`, now) >= settings.aiLimits.perDay)) return 0;
  return drainQueue(deps);
}
