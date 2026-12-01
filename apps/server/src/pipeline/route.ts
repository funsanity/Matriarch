import type { ApprovalMode, Id, Member, Memory, MemoryType } from '@matriarch/shared/types';
import { hunkHashes } from '@matriarch/shared/fingerprint';
import { isVerificationMissing } from '@matriarch/shared/verification';
import type { AppDeps } from '../app';
import { actorOf, audit } from '../audit/log';
import { expiresAtFor, getType } from '../catalog/types';
import { raiseEvent } from '../events/service';
import { httpError, HttpError } from '../http/errors';
import { appendToThread, getMemory, insertMemory, setStatus } from '../memories/store';
import { ModelOutputError } from '../models/types';
import { notify } from '../notify/deliver';
import { assertAiAllowed } from '../settings/ai-guard';
import { getSettings } from '../settings/store';
import { gateRule } from '../rules/selftest';
import { normalizeError } from '@matriarch/shared/triggers';
import { deleteDraft, loadDraft, normalizePath, type Candidate } from './generate';
import { KeyedLocks } from './locks';
import { reviewCandidate, type ReviewResult } from './review';

export type ShareOutcome =
  | { kind: 'returned'; score: number; comments: string }
  | { kind: 'pending'; memoryId: Id }
  | { kind: 'active'; memoryId: Id };

export type CandidateEdits = Partial<Pick<Candidate, 'typeId' | 'languageIds' | 'tags' | 'title' | 'summary' | 'body' | 'triggers' | 'appliesTo' | 'evidence' | 'checkRule'>>;

const STRICTNESS: Record<ApprovalMode, number> = { human: 3, approver: 2, auto: 1 };

export function passes(r: Pick<ReviewResult, 'solved' | 'verified' | 'score'>, threshold: number): boolean {
  return r.solved && r.verified && r.score >= threshold;
}

/** 批准方式最严格的类型（human > approver > auto）；门槛取几者最高。 */
export function strictestType(types: MemoryType[]): MemoryType {
  if (types.length === 0) throw new Error('strictestType: 空列表');
  const strictest = types.reduce((a, b) => (STRICTNESS[b.approval] > STRICTNESS[a.approval] ? b : a));
  return { ...strictest, threshold: Math.max(...types.map((t) => t.threshold)) };
}

/** 正在共享的草稿：同一份草稿重复提交（双击、客户端重试）时直接 409，不会入库两条。 */
const sharing = new Set<Id>();
/**
 * "同一个问题"锁：键为 项目 + 涉及文件 / 报错特征。同一问题的提交排队，后一个审查时能看到前一个的结果；
 * 不同问题互不等待。等待最多 5 分钟、持有最多 20 分钟（单次模型调用有 5 分钟硬时限），超时放行，防止锁死。
 */
const problemLocks = new KeyedLocks({ waitMs: 5 * 60_000, leaseMs: 20 * 60_000 });

/** 候选记忆对应的"同一个问题"键。 */
export function problemKeys(projectId: Id, c: Pick<Candidate, 'title' | 'triggers' | 'evidence'>): string[] {
  const files = [...c.triggers.files, ...c.evidence.map((e) => e.path)].map(normalizePath).filter(Boolean);
  const errors = c.triggers.errorSignatures.map(normalizeError).filter(Boolean);
  const keys = [...files.map((f) => `${projectId}:file:${f}`), ...errors.map((e) => `${projectId}:err:${e}`)];
  return keys.length ? keys : [`${projectId}:title:${c.title.trim().toLowerCase()}`];
}

/** 草稿生成之后才出现的同一问题记忆（待批准的、或刚生效的）：生成时的相似检索看不到它们。 */
function freshOverlaps(deps: AppDeps, projectId: Id, c: Candidate, since: string, known: Set<Id>): Memory[] {
  const keys = new Set(problemKeys(projectId, c));
  const rows = deps.db.query(
    "select id from memories where project_id = ? and (status = 'pending' or (status = 'active' and created_at >= ?)) order by created_at desc limit 50",
  ).all(projectId, since) as { id: Id }[];
  return rows
    .filter((r) => !known.has(r.id))
    .map((r) => getMemory(deps.db, r.id))
    .filter((m): m is Memory => !!m && problemKeys(projectId, m).some((k) => keys.has(k)))
    .slice(0, 3);
}

/** 共享草稿：同一草稿不重复处理；同一问题排队；然后校验 → 干净上下文审查 → 按最严格类型分流。 */
export async function shareDraft(deps: AppDeps, actor: Member, draftId: Id, edits: CandidateEdits, opts: { appendTo?: Id } = {}): Promise<ShareOutcome> {
  if (sharing.has(draftId)) httpError(409, 'DRAFT_BUSY', '该草稿正在共享处理中，请稍后查看结果');
  sharing.add(draftId);
  try {
    const stored = loadDraft(deps.db, draftId, deps.now());
    const c = stored?.draft.candidate;
    if (!stored || !c) return await shareDraftNow(deps, actor, draftId, edits, opts);
    return await problemLocks.run(problemKeys(stored.draft.projectId, { ...c, ...edits }), () => shareDraftNow(deps, actor, draftId, edits, opts));
  } finally {
    sharing.delete(draftId);
  }
}

async function shareDraftNow(deps: AppDeps, actor: Member, draftId: Id, edits: CandidateEdits, opts: { appendTo?: Id }): Promise<ShareOutcome> {
  const { db } = deps;
  const now = deps.now();
  const stored = loadDraft(db, draftId, now);
  if (!stored || stored.draft.authorId !== actor.id) httpError(404, 'NOT_FOUND', '草稿不存在或已过期');
  const { draft, input, hunks } = stored;
  if (!draft.candidate) httpError(422, 'NOT_WORTH', draft.reasonIfNot ?? '该草稿不值得记录');
  const candidate: Candidate = { ...draft.candidate, ...edits };
  if (isVerificationMissing(candidate.body.verification)) httpError(422, 'VERIFICATION_REQUIRED', '验证结果不能为空');
  const authorType = getType(db, candidate.typeId);
  const generatedType = getType(db, draft.candidate.typeId);
  if (!authorType || authorType.personal) httpError(422, 'VALIDATION', '不能以该类型共享');

  // 检查规则：先校验与自检（不通过的不交给审查），审查认为不合格也去掉；记忆本身照常走流程
  const gated = await gateRule(candidate.checkRule, input.diff);
  candidate.checkRule = gated.rule;
  const similar = draft.similar.map((s) => getMemory(db, s.id)).filter((m): m is Memory => !!m);
  similar.push(...freshOverlaps(deps, draft.projectId, candidate, stored.createdAt ?? now.toISOString(), new Set(similar.map((m) => m.id))));
  let review: ReviewResult;
  try {
    review = await reviewCandidate(deps, candidate, { diff: input.diff, similar });
  } catch (err) {
    if (err instanceof ModelOutputError) {
      raiseEvent(db, { type: 'pipeline-failed', projectId: draft.projectId, payload: { stage: 'review', draftId, message: err.message } }, now);
    }
    throw err;
  }
  const ruleNotes = gated.dropped ? [gated.dropped] : [];
  if (candidate.checkRule && !review.ruleOk) {
    ruleNotes.push(`审查认为规则不合格${review.ruleComments.trim() ? `：${review.ruleComments.trim()}` : ''}`);
    candidate.checkRule = null;
  }
  if (ruleNotes.length) review = { ...review, comments: `${review.comments}${review.comments ? '\n' : ''}检查规则已丢弃：${ruleNotes.join('；')}` };
  const reviewType = getType(db, review.typeId) ?? authorType;
  const final = strictestType([authorType, generatedType ?? authorType, reviewType]);

  if (!passes(review, final.threshold)) {
    notify(db, 'returned-to-author', { authorId: actor.id, projectId: draft.projectId, payload: { draftId, projectId: draft.projectId, score: review.score, comments: review.comments, candidate } }, now);
    deleteDraft(db, draftId);
    return { kind: 'returned', score: review.score, comments: review.comments };
  }

  const memory = insertMemory(db, {
    ...candidate,
    typeId: final.id,
    status: 'pending',
    review: { score: review.score, comments: review.comments, model: review.model },
    approvedBy: null,
    mergedInto: null,
    expiresAt: expiresAtFor(final, now),
    threadId: null,
  }, actorOf(actor), now);
  // 审查结论（AI 决定）单独记一条可撤销审计，进入抽查抽样
  audit(db, {
    actor: { kind: 'system-ai', role: 'reviewer' },
    action: 'review-pass',
    target: memory.id,
    before: null,
    after: { status: memory.status, score: review.score, threshold: final.threshold, comments: review.comments, types: { author: authorType.name, generated: generatedType?.name ?? null, review: reviewType.name } },
  }, now);
  for (const h of hunks) db.run('insert into hunk_hashes(project_id, hash, memory_id) values (?, ?, ?) on conflict do nothing', [draft.projectId, h, memory.id]);
  if (opts.appendTo) {
    const target = getMemory(db, opts.appendTo);
    if (target && target.projectId === memory.projectId) {
      const tid = target.threadId ?? appendToThread(db, target.id, null, now);
      appendToThread(db, memory.id, tid, now);
    }
  }
  deleteDraft(db, draftId);

  const paused = getSettings(db).aiRolePaused;
  if (final.approval === 'auto' && !paused.reviewer && !paused['type-policy']) {
    try {
      assertAiAllowed(db, { kind: 'system-ai', role: 'type-policy' }, 'auto-activate', now);
      setStatus(db, memory.id, 'active', { kind: 'system-ai', role: 'type-policy' }, now, { action: 'auto-activate', approvedBy: 'system:type-policy' });
      return { kind: 'active', memoryId: memory.id };
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 423)) throw err;
    }
  }
  raiseEvent(db, { type: 'pending-approval', projectId: memory.projectId, memoryId: memory.id, payload: { title: memory.title, approval: final.approval }, dedupeKey: `pending-approval:${memory.id}` }, now);
  return { kind: 'pending', memoryId: memory.id };
}

/** 供 CI 去重：草稿共享时记下的 hunk 哈希。 */
export function knownHunks(deps: AppDeps, projectId: Id): Set<string> {
  return new Set((deps.db.query('select hash from hunk_hashes where project_id = ?').all(projectId) as { hash: string }[]).map((r) => r.hash));
}

export { hunkHashes };
