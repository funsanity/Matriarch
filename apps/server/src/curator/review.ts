import type { Database } from 'bun:sqlite';
import type { Id, Member, Memory, Proposal, ProposalKind, ReviewRun, ReviewRunSummary } from '@matriarch/shared/types';
import type { AppDeps } from '../app';
import type { Actor } from '../audit/log';
import { publicProjectId } from '../catalog/projects';
import { getType } from '../catalog/types';
import { json } from '../db';
import { raiseEvent } from '../events/service';
import { isTeamStandard } from '../memories/ops';
import { getMemory } from '../memories/store';
import { callJson } from '../models/json';
import { ModelNotConfiguredError } from '../models/types';
import { ruleStats } from '../rules/hits';
import { validateRule } from '../rules/validate';
import { search } from '../search/search';
import { assertAiAllowed } from '../settings/ai-guard';
import { getSettings, type Settings } from '../settings/store';
import { feedbackCounts, likesTotal } from '../social/counts';
import { applyProposal } from './apply';
import { recomputeHealth } from './health';
import { CURATOR_REVIEW_SCHEMA, CURATOR_REVIEW_SYSTEM, CuratorReviewOutput, fence, type Suggestion } from './prompts';
import { createProposal, listProposals, reductionOf } from './proposals';
import { EMPTY_SUMMARY } from './runs';

export const CURATOR: Actor = { kind: 'system-ai', role: 'curator' };
/** 每次模型调用最多审几条。 */
export const BATCH = 5;
export const modelCallsFor = (count: number): number => Math.ceil(count / BATCH);

/** 只用于检索相似记忆的系统身份（不读收藏、不记读取）。 */
export const SYSTEM_READER: Member = {
  id: 'system:curator', name: 'curator', kind: 'human', ownerId: null, isAdmin: true, disabled: false, gitEmails: [], isDefaultAgent: false, usingDefaultPassword: false, searchTierCap: null, searchTier: null,
};

function favoritesCount(db: Database, id: Id): number {
  return (db.query('select count(*) n from favorites where memory_id = ?').get(id) as { n: number }).n;
}

function evidenceState(db: Database, id: Id): string {
  const open = (t: string) => !!db.query("select 1 from events where memory_id = ? and type = ? and status = 'open'").get(id, t);
  return open('evidence-invalid') ? '证据已失效' : open('version-mismatch') ? '依赖版本可能不适用' : '正常';
}

function readsCount(db: Database, id: Id): number {
  return (db.query('select count(*) n from read_logs r, json_each(r.memory_ids) j where j.value = ?').get(id) as { n: number }).n;
}

export function describe(db: Database, m: Memory, withStats: boolean): Record<string, unknown> {
  const base: Record<string, unknown> = {
    type: getType(db, m.typeId)?.name ?? '',
    status: m.status,
    title: m.title,
    summary: m.summary,
    body: m.body,
    triggers: m.triggers,
    appliesTo: m.appliesTo,
    ...(m.checkRule ? { checkRule: m.checkRule } : {}),
    updatedAt: m.updatedAt,
  };
  if (!withStats) return base;
  if (m.checkRule) {
    const st = ruleStats(db, m);
    base.ruleStats = { hits: st.hits, falsePositives: st.falsePositives };
  }
  const fb = feedbackCounts(db, m.id);
  const avoided = (db.query('select avoided_total n from memories where id = ?').get(m.id) as { n: number }).n;
  return {
    ...base,
    usage: { reads: readsCount(db, m.id), useful: fb.useful, useless: fb.useless, wrong: fb.wrong, avoided, likes: likesTotal(db, m.id), favorites: favoritesCount(db, m.id) },
    evidence: evidenceState(db, m.id),
    health: m.health ?? null,
    healthParts: m.healthParts ?? null,
  };
}

function similarFor(db: Database, batch: Memory[]): Memory[] {
  const inBatch = new Set(batch.map((m) => m.id));
  const out = new Map<Id, Memory>();
  for (const m of batch) {
    const text = [m.title, ...m.triggers.keywords.slice(0, 5)].join(' ');
    const hits = search(db, { member: SYSTEM_READER, projectId: m.projectId, text, limit: 6 });
    let n = 0;
    for (const h of hits) {
      if (n >= 3) break;
      if (inBatch.has(h.entry.id) || out.has(h.entry.id)) continue;
      const s = getMemory(db, h.entry.id);
      if (s) { out.set(s.id, s); n++; }
    }
  }
  return [...out.values()];
}

export function buildCuratorUser(db: Database, batch: Memory[], similar: Memory[], reason?: string): string {
  return [
    // 原因可能含用户反馈理由、上报内容（不可信）：放进隔离区块
    reason ? `## 本次复审原因\n${fence(reason)}` : '',
    `## 本批记忆（${batch.length} 条）\n${batch.map((m) => `### 记忆 ${m.id}\n${JSON.stringify(describe(db, m, true), null, 2)}`).join('\n\n')}`,
    `## 相似记忆\n${similar.length ? similar.map((m) => `### 相似 ${m.id}\n${JSON.stringify(describe(db, m, false), null, 2)}`).join('\n\n') : '（无）'}`,
  ].filter(Boolean).join('\n\n');
}

/** 必须先确认的原因（无则 null）。 */
export function mustReasonFor(db: Database, s: Settings, kind: ProposalKind, memories: Memory[]): string | null {
  const reasons: string[] = [];
  if (kind === 'promote') reasons.push('升级为团队标准一律先确认');
  if (memories.some((m) => isTeamStandard(db, m))) reasons.push('涉及团队标准');
  const affected = kind === 'merge' ? memories.slice(1) : kind === 'delete' ? memories : [];
  const hot = affected.filter((m) => likesTotal(db, m.id) >= s.spotCheck.popular || favoritesCount(db, m.id) >= s.spotCheck.popular);
  if (hot.length) reasons.push(`热门记忆（点赞或收藏 ≥ ${s.spotCheck.popular}）：${hot.map((m) => `《${m.title}》`).join('、')}`);
  if (s.aiRolePaused.curator) reasons.push('整理 AI 已被抽查护栏自动暂停');
  if (s.aiPaused) reasons.push('AI 自动操作已全部暂停');
  return reasons.length ? reasons.join('；') : null;
}

/** 是否直接执行：执行模式为 direct、没有必须确认的原因、且 AI 未被暂停（全局或整理角色；模型调用期间可能刚被暂停）。 */
export function decideExecution(_db: Database, p: Pick<Proposal, 'mustReason'>, s: Settings): { direct: boolean; mustReason: string | null } {
  return { direct: s.executionMode === 'direct' && !p.mustReason && !s.aiRolePaused.curator && !s.aiPaused, mustReason: p.mustReason };
}

interface Validated { kind: ProposalKind; memories: Memory[]; content: Suggestion['content']; reason: string }

/**
 * 去掉值为 undefined 的字段；检查规则改写必须通过 validateRule（不合格的改写被丢弃，规则保持原样），
 * null 表示去掉规则。
 */
function sanitizeContent(c: Suggestion['content']): Suggestion['content'] {
  if (!c) return c;
  const out = Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined)) as NonNullable<Suggestion['content']>;
  if (out.checkRule) {
    const v = validateRule(out.checkRule);
    if (v.ok) out.checkRule = v.rule as typeof out.checkRule;
    else delete out.checkRule;
  }
  return out;
}

/** 提示里每条记忆当时的版本（id → version）。 */
export const versionsOf = (ms: Memory[]): Map<Id, number> => new Map(ms.map((m) => [m.id, m.version]));

/**
 * 校验一条建议：id 必须在本次提示里、可见（本批项目或公共知识库）、状态为 active/pending，
 * 且版本与提示快照一致（模型调用期间被人改过 → 丢弃，避免覆盖人的修改）。
 */
function validate(db: Database, sg: Suggestion, snapshot: Map<Id, number>, projects: Set<Id>): Validated | null {
  const ids = [...new Set(sg.ids)];
  if (!ids.every((id) => snapshot.has(id))) return null;
  const ms = ids.map((id) => getMemory(db, id));
  if (ms.some((m) => !m || (m.status !== 'active' && m.status !== 'pending') || !projects.has(m.projectId) || m.version !== snapshot.get(m.id))) return null;
  const memories = ms as Memory[];
  const content = sanitizeContent(sg.content);
  sg = { ...sg, content };
  const hasContent = !!content && Object.keys(content).length > 0;
  switch (sg.kind) {
    case 'merge':
      if (memories.length < 2 || memories[0]!.status !== 'active' || new Set(memories.map((m) => m.projectId)).size !== 1) return null;
      break;
    case 'delete':
    case 'expire':
      if (memories.length !== 1) return null;
      break;
    case 'update':
      if (memories.length !== 1 || !hasContent) return null;
      break;
    case 'promote': {
      const c = sg.content;
      if (!c?.title || !c.summary || !c.body || !c.triggers) return null;
      break;
    }
  }
  return { kind: sg.kind, memories, content: hasContent ? sg.content : null, reason: sg.reason };
}

function sameOpenProposal(db: Database, projectId: Id, kind: ProposalKind, ids: Id[]): boolean {
  const key = JSON.stringify(ids);
  return listProposals(db, { projectId, status: 'proposed' }).some((p) => p.kind === kind && JSON.stringify(p.memoryIds) === key);
}

/** 写整理评价；建议种类与上次不同则 review_flips + 1。 */
function writeVerdict(db: Database, id: Id, a: { health: number; purpose: string; stillValid: boolean; notes: string } | undefined, kinds: ProposalKind[], now: Date): void {
  const row = db.query('select curator_verdict from memories where id = ?').get(id) as { curator_verdict: string | null } | null;
  if (!row) return;
  const prev = json.parse<{ kinds?: ProposalKind[] } | null>(row.curator_verdict, null);
  const sorted = [...new Set(kinds)].sort();
  const flipped = prev?.kinds !== undefined && JSON.stringify(prev.kinds) !== JSON.stringify(sorted);
  const verdict = { ...(a ?? {}), kinds: sorted, at: now.toISOString() };
  db.run(`update memories set curator_verdict = ?, reviewed_at = ?${flipped ? ', review_flips = review_flips + 1' : ''} where id = ?`, [JSON.stringify(verdict), now.toISOString(), id]);
}

/** 生成并处理建议（复审、整理指令共用）。返回创建的建议。 */
export function processSuggestions(
  deps: AppDeps,
  suggestions: Suggestion[],
  ctx: {
    runId: Id | null;
    snapshot: Map<Id, number>;
    projects: Set<Id>;
    summary: ReviewRunSummary;
    forcePreview?: boolean;
    /** 触发型复审（由反馈 / 上报触发，原因可能被注入）：涉及这些记忆以外的建议一律先确认。 */
    confineTo?: Set<Id>;
  },
): Proposal[] {
  const { db } = deps;
  const now = deps.now();
  const s = getSettings(db);
  const created: Proposal[] = [];
  for (const sg of suggestions) {
    const v = validate(db, sg, ctx.snapshot, ctx.projects);
    if (!v) { ctx.summary.dropped++; continue; }
    const ids = v.memories.map((m) => m.id);
    const projectId = v.memories[0]!.projectId;
    if (!ctx.forcePreview && sameOpenProposal(db, projectId, v.kind, ids)) continue;
    const outside = ctx.confineTo && ids.some((id) => !ctx.confineTo!.has(id)) ? '由反馈或上报触发的复审涉及被触发记忆以外的记忆' : null;
    const mustReason = [mustReasonFor(db, s, v.kind, v.memories), outside].filter(Boolean).join('；') || null;
    let p = createProposal(db, {
      runId: ctx.runId,
      projectId,
      kind: v.kind,
      memoryIds: ids,
      content: (v.content ?? null) as Proposal['content'],
      reason: v.reason,
      mustConfirm: !!mustReason,
      mustReason,
      // 取自提示快照（validate 已保证与当前版本一致）
      baseVersions: Object.fromEntries(v.memories.map((m) => [m.id, ctx.snapshot.get(m.id)!])),
    }, now);
    ctx.summary.suggestions[v.kind] = (ctx.summary.suggestions[v.kind] ?? 0) + 1;
    ctx.summary.potentialReduction += reductionOf(p);
    created.push(p);
    if (ctx.forcePreview) continue;
    const { direct } = decideExecution(db, p, s);
    if (direct) {
      try {
        p = applyProposal(db, p, CURATOR, now);
        ctx.summary.applied++;
        ctx.summary.netReduction += reductionOf(p);
        created[created.length - 1] = p;
        continue;
      } catch (err) {
        console.error('curator direct apply failed', err);
      }
    }
    raiseEvent(db, {
      type: 'review-suggestion',
      projectId,
      memoryId: ids[0]!,
      payload: { proposalId: p.id, kind: p.kind, reason: p.reason, mustReason, titles: v.memories.map((m) => m.title) },
      dedupeKey: `review-suggestion:${p.id}`,
    }, now);
  }
  return created;
}

/** 整理 AI 复审一组记忆：每 BATCH 条一次模型调用；按执行模式直接执行或产生待确认建议。 */
export async function reviewMemories(deps: AppDeps, ids: Id[], run: Pick<ReviewRun, 'id' | 'scope'> & { kind?: ReviewRun['kind'] }): Promise<ReviewRunSummary> {
  const { db } = deps;
  const summary: ReviewRunSummary = { ...EMPTY_SUMMARY, suggestions: {} };
  const memories = [...new Set(ids)].map((id) => getMemory(db, id)).filter((m): m is Memory => !!m && (m.status === 'active' || m.status === 'pending'));
  if (memories.length === 0) return summary;
  if (!deps.models?.has('curator')) throw new ModelNotConfiguredError('curator');
  const adapter = deps.models.get('curator');
  const pub = publicProjectId(db);
  for (let i = 0; i < memories.length; i += BATCH) {
    // 批次开始时重新读取：前一批的执行可能已经合并或删除了它们
    const batch = memories.slice(i, i + BATCH).map((m) => getMemory(db, m.id)!).filter((m) => m.status === 'active' || m.status === 'pending');
    if (batch.length === 0) continue;
    assertAiAllowed(db, CURATOR, 'review', deps.now());
    const similar = similarFor(db, batch);
    const snapshot = versionsOf([...batch, ...similar]);
    const out = await callJson(adapter, { system: CURATOR_REVIEW_SYSTEM, user: buildCuratorUser(db, batch, similar, run.scope.reason), schema: CURATOR_REVIEW_SCHEMA }, CuratorReviewOutput);
    summary.modelCalls++;
    summary.reviewed += batch.length;
    const projects = new Set([...batch.map((m) => m.projectId), pub]);
    const confineTo = run.kind === 'trigger' ? new Set(ids) : undefined;
    const created = processSuggestions(deps, out.suggestions, { runId: run.id, snapshot, projects, summary, confineTo });
    const now = deps.now();
    for (const m of batch) {
      const kinds = created.filter((p) => p.memoryIds.includes(m.id)).map((p) => p.kind);
      writeVerdict(db, m.id, out.assessments.find((a) => a.id === m.id), kinds, now);
    }
    recomputeHealth(db, { ids: batch.map((m) => m.id), now });
  }
  return summary;
}
