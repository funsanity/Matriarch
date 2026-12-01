import { z } from 'zod';
import { matchErrors } from '@matriarch/shared/triggers';
import type { Id, Memory, MemoryContent, Proposal, ReviewRun, ReviewRunSummary } from '@matriarch/shared/types';
import type { AppDeps } from '../app';
import { getType } from '../catalog/types';
import { getEvent, raiseEvent } from '../events/service';
import { getMemory } from '../memories/store';
import { callJson } from '../models/json';
import { ModelNotConfiguredError, ModelOutputError } from '../models/types';
import { toRecallEntry } from '../search/ranking';
import { assertAiAllowed } from '../settings/ai-guard';
import { getSettings } from '../settings/store';
import { applyProposal } from './apply';
import { DATA_NOT_INSTRUCTIONS, fence } from './prompts';
import { createProposal } from './proposals';
import { CURATOR, decideExecution, mustReasonFor } from './review';
import { EMPTY_SUMMARY } from './runs';

/**
 * 漏召回自学习（设计 §8）：某条记忆的报错在会话里出现了，但它没有在报错之前被召回。
 * 整理 AI 根据当时的任务描述、改过的文件改写摘要与召回线索（关键词 / 错误特征 / 文件），
 * 让下次在动手前就能被召回。改写后原报错必须仍能命中，否则丢弃改写。
 */

export const RELEARN_SYSTEM = `你是团队记忆系统的整理员。团队的 AI 编程助手在动手前会按"提示词里的关键词""将要修改的文件""命令报错的错误特征"自动召回记忆。

下面这条记忆本该在会话里被召回，却直到报错出现之后才被想起（漏召回）。你会看到记忆本身、当时的任务描述（用户的前几条提示词）、会话里改过的文件，以及当时的报错。

请改写这条记忆的召回线索，让下次在类似任务开始时、或改到相关文件时就能召回它：
- summary：一句话摘要，点明在什么情况下会遇到这个问题、怎么解决。
- keywords：给 5–12 个检索关键词：覆盖中文和英文说法、成员描述症状时的口语说法、涉及的模块 / 组件名、常见同义词；每个词简短具体，避免"修复""问题"这类泛词；给出完整列表（保留仍有用的原关键词）。
- errorSignatures：能识别这个报错的特征行（去掉路径、行号、时间等易变部分），给出完整列表；必须仍能匹配本次报错。
- files：与这个问题相关的文件（仓库相对路径，可用 glob，如 assets/ui/*.ts），给出完整列表。
- reason：一两句中文说明为什么这样改。
只输出 JSON，不要输出其他文字。
${DATA_NOT_INSTRUCTIONS}`;

export const RelearnOutput = z.object({
  summary: z.string().default(''),
  keywords: z.array(z.string()).default([]),
  errorSignatures: z.array(z.string()).default([]),
  files: z.array(z.string()).default([]),
  reason: z.string().default(''),
});
export type RelearnOutput = z.infer<typeof RelearnOutput>;

const strs = { type: 'array', items: { type: 'string' } } as const;
export const RELEARN_SCHEMA = {
  type: 'object',
  required: ['summary', 'keywords', 'errorSignatures', 'files', 'reason'],
  properties: { summary: { type: 'string' }, keywords: strs, errorSignatures: strs, files: strs, reason: { type: 'string' } },
} as const;

export interface RelearnContext { errorText: string; files: string[]; task: string }

export function buildRelearnUser(db: AppDeps['db'], m: Memory, ctx: RelearnContext): string {
  const memory = {
    type: getType(db, m.typeId)?.name ?? '',
    title: m.title,
    summary: m.summary,
    body: m.body,
    triggers: m.triggers,
    appliesTo: m.appliesTo,
  };
  return [
    `## 漏召回的记忆\n### 记忆 ${m.id}\n${JSON.stringify(memory, null, 2)}`,
    // 以下三节来自会话上报（不可信）：放进隔离区块
    `## 当时的任务描述\n${fence(ctx.task.trim() || '（未知）')}`,
    `## 会话里改过的文件\n${fence(ctx.files.length ? ctx.files.map((f) => `- ${f}`).join('\n') : '（无）')}`,
    `## 当时的报错\n${fence(ctx.errorText.slice(0, 4000))}`,
  ].join('\n\n');
}

const clean = (xs: string[], max: number): string[] => [...new Set(xs.map((x) => x.trim()).filter(Boolean))].slice(0, max);

/** 由模型输出得出候选内容：空列表沿用原值。 */
function candidateContent(m: Memory, out: RelearnOutput): Pick<MemoryContent, 'summary' | 'triggers'> {
  const pick = (next: string[], prev: string[], max: number) => {
    const c = clean(next, max);
    return c.length ? c : prev;
  };
  return {
    summary: out.summary.trim() || m.summary,
    triggers: {
      keywords: pick(out.keywords, m.triggers.keywords, 20),
      errorSignatures: pick(out.errorSignatures, m.triggers.errorSignatures, 10),
      files: pick(out.files, m.triggers.files, 20),
    },
  };
}

function failRelearn(deps: AppDeps, m: Memory, message: string, extra: Record<string, unknown> = {}): void {
  raiseEvent(deps.db, {
    type: 'pipeline-failed',
    projectId: m.projectId,
    memoryId: m.id,
    payload: { stage: 'relearn', memoryId: m.id, title: m.title, message, ...extra },
    dedupeKey: `pipeline-failed:relearn:${m.id}`,
  }, deps.now());
}

/**
 * 漏召回改写一条记忆。返回产生的建议（直接执行时为 applied）；
 * 记忆已不在 / 改写后原报错不再命中 → 不改写，记 pipeline-failed { stage: 'relearn' }，返回 null。
 */
export async function relearnMemory(
  deps: AppDeps,
  memoryId: Id,
  ctx: RelearnContext,
  opts: { runId?: Id | null; summary?: ReviewRunSummary } = {},
): Promise<Proposal | null> {
  const { db } = deps;
  const summary = opts.summary ?? { ...EMPTY_SUMMARY, suggestions: {} };
  const m = getMemory(db, memoryId);
  if (!m || (m.status !== 'active' && m.status !== 'pending')) return null;
  if (!deps.models?.has('curator')) throw new ModelNotConfiguredError('curator');
  assertAiAllowed(db, CURATOR, 'review', deps.now());
  let out: RelearnOutput;
  try {
    out = await callJson(deps.models.get('curator'), { system: RELEARN_SYSTEM, user: buildRelearnUser(db, m, ctx), schema: RELEARN_SCHEMA }, RelearnOutput);
  } catch (err) {
    if (err instanceof ModelOutputError) failRelearn(deps, m, err.message);
    throw err;
  }
  summary.modelCalls++;
  summary.reviewed++;

  // 验收：用候选内容先验证，原报错必须仍能命中，否则不改写
  const cur = getMemory(db, memoryId);
  if (!cur || (cur.status !== 'active' && cur.status !== 'pending')) return null;
  // 模型调用期间被人改过 → 丢弃改写，不覆盖人的修改
  if (cur.version !== m.version) {
    summary.dropped++;
    return null;
  }
  const content = candidateContent(cur, out);
  const candidate: Memory = { ...cur, summary: content.summary, triggers: content.triggers };
  if (matchErrors(ctx.errorText, [toRecallEntry(db, candidate, 0)]).length === 0) {
    summary.dropped++;
    failRelearn(deps, cur, '改写后的错误特征不能命中原报错，已丢弃改写', { errorSignatures: content.triggers.errorSignatures });
    return null;
  }

  const now = deps.now();
  const s = getSettings(db);
  const mustReason = mustReasonFor(db, s, 'relearn', [cur]);
  let p = createProposal(db, {
    runId: opts.runId ?? null,
    projectId: cur.projectId,
    kind: 'relearn',
    memoryIds: [cur.id],
    content: content as Proposal['content'],
    reason: out.reason.trim() || '漏召回：补全召回线索',
    mustConfirm: !!mustReason,
    mustReason,
    baseVersions: { [cur.id]: cur.version },
  }, now);
  summary.suggestions.relearn = (summary.suggestions.relearn ?? 0) + 1;
  if (decideExecution(db, p, s).direct) {
    try {
      p = applyProposal(db, p, CURATOR, now);
      summary.applied++;
      return p;
    } catch (err) {
      console.error('relearn direct apply failed', err);
    }
  }
  raiseEvent(db, {
    type: 'review-suggestion',
    projectId: cur.projectId,
    memoryId: cur.id,
    payload: { proposalId: p.id, kind: p.kind, reason: p.reason, mustReason, titles: [cur.title] },
    dedupeKey: `review-suggestion:${p.id}`,
  }, now);
  return p;
}

/** 处理一次排队中的漏召回改写（drainTriggers 调用）：上下文取自来源 missed-recall 事件。 */
export async function relearnRun(deps: AppDeps, run: Pick<ReviewRun, 'id' | 'scope'>): Promise<ReviewRunSummary> {
  const summary: ReviewRunSummary = { ...EMPTY_SUMMARY, suggestions: {} };
  const memoryId = run.scope.ids?.[0];
  const ev = run.scope.relearn ? getEvent(deps.db, run.scope.relearn.eventId) : null;
  // 事件已被人处理（关闭）或记忆不在 → 不再改写
  if (!memoryId || !ev || ev.status !== 'open') return summary;
  const payload = (ev.payload ?? {}) as { errorText?: unknown; files?: unknown; task?: unknown };
  const ctx: RelearnContext = {
    errorText: typeof payload.errorText === 'string' ? payload.errorText : '',
    files: Array.isArray(payload.files) ? payload.files.filter((f): f is string => typeof f === 'string') : [],
    task: typeof payload.task === 'string' ? payload.task : '',
  };
  if (!ctx.errorText.trim()) return summary;
  await relearnMemory(deps, memoryId, ctx, { runId: run.id, summary });
  return summary;
}
