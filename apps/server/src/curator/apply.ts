import type { Database } from 'bun:sqlite';
import type { Id, MemoryBody, MemoryContent, Proposal, Triggers } from '@matriarch/shared/types';
import { isVerificationMissing } from '@matriarch/shared/verification';
import type { Actor } from '../audit/log';
import { closeEventsFor } from '../events/service';
import { httpError } from '../http/errors';
import { deleteMemory, expireMemory, isTeamStandard, mergeMemories, promoteToStandard, updateContent } from '../memories/ops';
import { getMemory } from '../memories/store';
import { getProposal, setProposalStatus } from './proposals';

/** 建议产生后记忆被改过版本、删除或合并 → 返回原因（过时）。 */
export function staleReason(db: Database, p: Proposal): string | null {
  for (const id of p.memoryIds) {
    const m = getMemory(db, id);
    if (!m) return `记忆 ${id} 已不存在`;
    if (m.status !== 'active' && m.status !== 'pending') return `记忆《${m.title}》已${m.status === 'merged' ? '被合并' : m.status === 'recycled' ? '被删除' : '过期'}`;
    const base = p.baseVersions[id];
    if (base !== undefined && m.version !== base) return `记忆《${m.title}》在建议产生后被修改过（v${base} → v${m.version}）`;
  }
  return null;
}

const decider = (actor: Actor): Id | null => (actor.kind === 'system-ai' ? null : actor.memberId);

const filled = (s: unknown): s is string => typeof s === 'string' && s.trim() !== '';

/**
 * 整理 AI 给的内容逐字段合并到当前记忆上：body 的每个字段、triggers 的每个列表只有非空时才覆盖，
 * 空的沿用原值（模型只给部分字段时不清空其余字段）；缺少验证说明时沿用原记忆的验证说明（验证必填）。
 */
export function overCurrent(db: Database, id: Id, c: Partial<MemoryContent> | null): Partial<MemoryContent> | undefined {
  if (!c) return undefined;
  const cur = getMemory(db, id);
  if (!cur) return c;
  const out: Partial<MemoryContent> = { ...c };
  if (c.body) {
    const body = { ...cur.body };
    for (const k of Object.keys(body) as (keyof MemoryBody)[]) {
      const v = (c.body as Partial<MemoryBody>)[k];
      if (filled(v) && !(k === 'verification' && isVerificationMissing(v))) body[k] = v;
    }
    out.body = body;
  }
  if (c.triggers) {
    const triggers = { ...cur.triggers };
    for (const k of Object.keys(triggers) as (keyof Triggers)[]) {
      const v = (c.triggers as Partial<Triggers>)[k];
      if (Array.isArray(v) && v.some(filled)) triggers[k] = v.filter(filled);
    }
    out.triggers = triggers;
  }
  return out;
}

/**
 * 执行一条建议。过时（版本 / 状态与产生时不同）→ 标为 stale 并 409，不做任何修改。
 * 成功后建议为 applied，关联的 review-suggestion 事件关闭。
 */
export function applyProposal(db: Database, proposal: Proposal, actor: Actor, now: Date = new Date()): Proposal {
  const p = getProposal(db, proposal.id) ?? proposal;
  if (p.status !== 'proposed') httpError(409, 'CONFLICT', `建议已${p.status === 'applied' ? '执行' : '处理'}`);
  if (p.kind === 'promote' && actor.kind !== 'human') httpError(403, 'HUMAN_ONLY', '升级为团队标准只能由人类确认');
  if (actor.kind !== 'human' && p.memoryIds.some((id) => { const m = getMemory(db, id); return !!m && isTeamStandard(db, m); })) {
    httpError(403, 'HUMAN_ONLY', '涉及团队标准的建议只能由人类确认');
  }
  const stale = staleReason(db, p);
  if (stale) {
    setProposalStatus(db, p.id, 'stale', { decidedBy: decider(actor), now });
    closeEventsFor(db, p.memoryIds[0]!, 'review-suggestion', `stale:${p.id}`, decider(actor) ?? 'system', now, `review-suggestion:${p.id}`);
    httpError(409, 'STALE', `建议已过时：${stale}`);
  }
  return db.transaction(() => {
    let auditId: Id;
    const [first, ...rest] = p.memoryIds as [Id, ...Id[]];
    switch (p.kind) {
      case 'merge':
        auditId = mergeMemories(db, actor, first, rest, { content: overCurrent(db, first, p.content), now }).auditId;
        break;
      case 'promote': {
        const c = p.content as MemoryContent | null;
        if (!c?.title || !c.summary || !c.body || !c.triggers) httpError(422, 'VALIDATION', '升级建议缺少完整内容');
        auditId = promoteToStandard(db, actor, p.memoryIds, overCurrent(db, first, c) as MemoryContent, { now }).auditId;
        break;
      }
      case 'update':
      case 'relearn':
        if (!p.content) httpError(422, 'VALIDATION', '更新建议缺少内容');
        auditId = updateContent(db, actor, first, overCurrent(db, first, p.content)!, p.baseVersions[first] ?? getMemory(db, first)!.version, p.kind, now).auditId;
        break;
      case 'delete':
        auditId = deleteMemory(db, actor, first, now).auditId;
        break;
      case 'expire':
        auditId = expireMemory(db, actor, first, now).auditId;
        break;
    }
    closeEventsFor(db, first, 'review-suggestion', 'apply', decider(actor) ?? 'system', now, `review-suggestion:${p.id}`);
    // 漏召回改写生效 → 该记忆的漏召回事件随之关闭
    if (p.kind === 'relearn') closeEventsFor(db, first, 'missed-recall', 'relearn', decider(actor) ?? 'system', now);
    return setProposalStatus(db, p.id, 'applied', { auditId, decidedBy: decider(actor), now });
  })();
}

/** 拒绝建议：关闭事件。 */
export function rejectProposal(db: Database, proposal: Proposal, actor: Actor, note: string | undefined, now: Date = new Date()): Proposal {
  const p = getProposal(db, proposal.id) ?? proposal;
  if (p.status !== 'proposed') httpError(409, 'CONFLICT', '建议已处理');
  return db.transaction(() => {
    closeEventsFor(db, p.memoryIds[0]!, 'review-suggestion', note?.trim() ? `reject: ${note.trim()}` : 'reject', decider(actor) ?? 'system', now, `review-suggestion:${p.id}`);
    return setProposalStatus(db, p.id, 'rejected', { decidedBy: decider(actor), now });
  })();
}
