import { z } from 'zod';
import type { Id, Memory } from '@matriarch/shared/types';
import type { AppDeps } from '../app';
import { getType, listTypes } from '../catalog/types';
import { listLanguages } from '../catalog/languages';
import { callJson } from '../models/json';
import { ModelNotConfiguredError } from '../models/types';
import { assertAiAllowed } from '../settings/ai-guard';
import type { Candidate } from './generate';

export interface ReviewResult {
  score: number;
  solved: boolean;
  verified: boolean;
  typeId: Id;
  comments: string;
  triggersOk: boolean;
  /** 三期：检查规则是否合格（没有规则时为 true）。 */
  ruleOk: boolean;
  ruleComments: string;
  model: string;
}

export const REVIEW_SYSTEM = `你是团队记忆系统的独立审查员。你会收到一条候选记忆、对应的代码变更（diff）、它声称的验证结果，以及库里已有的相似记忆。你看不到它是如何产生的，也不需要知道。

硬性前提（任何一条不满足，solved 或 verified 置为 false，score 不超过 40）：
- solved：候选描述的问题确实已被 diff 中的改动解决，而不是尝试、推测或计划。
- verified：verification 字段给出了具体、可核实的验证依据（真机、单测名、复现步骤通过等），而不是空话。

在满足前提的基础上按以下标准打 0–100 分：
- 可复用性：别人以后会不会再遇到；显而易见或一次性的问题给低分。
- 与证据一致：描述与 diff 是否吻合；与 diff 矛盾直接低分。报错特征来自运行时输出（测试、日志、控制台），通常只出现在没被修改的测试或运行结果里，diff 中看不到属于正常情况，不能因此扣分；只判断它是否具体、与问题描述相符。
- 准确性：根因与解决办法是否站得住。
- 是否重复：与相似记忆讲的是同一件事且没有新信息时给低分，并在 comments 里说明。
- 是否含敏感信息：含密钥、令牌、密码、个人信息时给 0 分。
- 触发条件是否合理：文件路径与报错特征能否在相关场景准确命中、不会大量误报；不合理时 triggersOk=false。触发文件指向本项目里出过问题的文件是正常做法（用于改文件前提醒），经验本身具有通用性时不要因此扣分，可以在 type 中改为更合适的类型。
- 检查规则（checkRule，没有时忽略）：规则用来让客户端与 CI 自动拦截同样的出错写法（逐行正则匹配 files 范围内的文件）。判断它是否准确（命中的确实是 diff 中被删除的出错写法，而不是正常代码）、是否过宽（files 范围或 pattern 会在大量正常代码上误报）。规则不合格时 ruleOk=false，并在 ruleComments 用一句话说明；规则不合格不影响记忆本身的评分。没有规则时 ruleOk=true、ruleComments 为空。

同时从给定类型列表中确认或修正记忆类型（type）。comments 用一两句中文说明主要扣分点。只输出一个 JSON 对象。`;

export const ReviewOutput = z.object({
  score: z.number().min(0).max(100),
  solved: z.boolean(),
  verified: z.boolean(),
  type: z.string().default(''),
  comments: z.string().default(''),
  triggersOk: z.boolean().default(true),
  ruleOk: z.boolean().default(true),
  ruleComments: z.string().default(''),
});

export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['score', 'solved', 'verified', 'type', 'comments', 'triggersOk', 'ruleOk', 'ruleComments'],
  properties: {
    score: { type: 'number' },
    solved: { type: 'boolean' },
    verified: { type: 'boolean' },
    type: { type: 'string' },
    comments: { type: 'string' },
    triggersOk: { type: 'boolean' },
    ruleOk: { type: 'boolean' },
    ruleComments: { type: 'string' },
  },
} as const;

function describe(deps: AppDeps, c: Pick<Memory, 'typeId' | 'languageIds' | 'title' | 'summary' | 'body' | 'triggers' | 'appliesTo' | 'evidence' | 'checkRule'>) {
  const langs = listLanguages(deps.db);
  return {
    ...(c.checkRule ? { checkRule: c.checkRule } : {}),
    type: getType(deps.db, c.typeId)?.name ?? '',
    languages: c.languageIds.map((id) => langs.find((l) => l.id === id)?.name).filter(Boolean),
    title: c.title,
    summary: c.summary,
    body: c.body,
    triggers: c.triggers,
    appliesTo: c.appliesTo,
    evidence: c.evidence,
  };
}

/** 干净上下文审查：只传候选、diff、相似记忆全文与验证结果。 */
export function buildReviewUser(deps: AppDeps, c: Candidate, ctx: { diff: string; similar: Memory[] }): string {
  const typeNames = listTypes(deps.db).filter((t) => !t.personal).map((t) => t.name);
  return [
    `可选类型：${typeNames.join('、')}`,
    `## 候选记忆\n${JSON.stringify(describe(deps, c), null, 2)}`,
    `## 声称的验证结果\n${c.body.verification}`,
    `## 报错特征（来自运行输出，diff 中通常看不到）\n${c.triggers.errorSignatures.length ? c.triggers.errorSignatures.map((x) => `- ${x}`).join('\n') : '（无）'}`,
    `## 代码变更（diff）\n${ctx.diff || '（无）'}`,
    `## 已有相似记忆\n${ctx.similar.length ? ctx.similar.map((m) => JSON.stringify({ id: m.id, ...describe(deps, m) }, null, 2)).join('\n\n') : '（无）'}`,
  ].join('\n\n');
}

export async function reviewCandidate(deps: AppDeps, c: Candidate, ctx: { diff: string; similar: Memory[] }): Promise<ReviewResult> {
  assertAiAllowed(deps.db, { kind: 'system-ai', role: 'reviewer' }, 'review', deps.now());
  if (!deps.models) throw new ModelNotConfiguredError('reviewer');
  const adapter = deps.models.get('reviewer');
  const out = await callJson(adapter, { system: REVIEW_SYSTEM, user: buildReviewUser(deps, c, ctx), schema: REVIEW_SCHEMA }, ReviewOutput);
  const type = listTypes(deps.db).find((t) => !t.personal && t.name === out.type.trim());
  return {
    score: Math.round(out.score),
    solved: out.solved,
    verified: out.verified,
    typeId: type?.id ?? c.typeId,
    comments: out.comments,
    triggersOk: out.triggersOk,
    ruleOk: out.ruleOk,
    ruleComments: out.ruleComments,
    model: adapter.label,
  };
}
