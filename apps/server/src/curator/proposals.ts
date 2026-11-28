import type { Database } from 'bun:sqlite';
import type { Id, Proposal, ProposalStatus } from '@matriarch/shared/types';
import { json, newId } from '../db';

export function proposalFromRow(r: any): Proposal {
  return {
    id: r.id,
    runId: r.run_id ?? null,
    projectId: r.project_id,
    kind: r.kind,
    memoryIds: json.parse(r.memory_ids, []),
    content: json.parse(r.content, null),
    reason: r.reason,
    mustConfirm: r.must_confirm === 1,
    mustReason: r.must_reason ?? null,
    status: r.status,
    auditId: r.audit_id ?? null,
    baseVersions: json.parse(r.base_versions, {}),
    createdAt: r.created_at,
    decidedBy: r.decided_by ?? null,
    decidedAt: r.decided_at ?? null,
  };
}

export function getProposal(db: Database, id: Id): Proposal | null {
  const r = db.query('select * from proposals where id = ?').get(id);
  return r ? proposalFromRow(r) : null;
}

export type NewProposal = Pick<Proposal, 'runId' | 'projectId' | 'kind' | 'memoryIds' | 'content' | 'reason' | 'mustConfirm' | 'mustReason' | 'baseVersions'>;

export function createProposal(db: Database, p: NewProposal, now: Date): Proposal {
  const id = newId();
  db.run(
    `insert into proposals(id, run_id, project_id, kind, memory_ids, content, reason, must_confirm, must_reason, status, base_versions, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`,
    [id, p.runId, p.projectId, p.kind, JSON.stringify(p.memoryIds), p.content ? JSON.stringify(p.content) : null, p.reason,
      p.mustConfirm ? 1 : 0, p.mustReason, JSON.stringify(p.baseVersions), now.toISOString()],
  );
  return getProposal(db, id)!;
}

export function setProposalStatus(
  db: Database,
  id: Id,
  status: ProposalStatus,
  o: { auditId?: Id | null; decidedBy?: Id | null; now: Date },
): Proposal {
  db.run('update proposals set status = ?, audit_id = coalesce(?, audit_id), decided_by = ?, decided_at = ? where id = ?', [
    status, o.auditId ?? null, o.decidedBy ?? null, o.now.toISOString(), id,
  ]);
  return getProposal(db, id)!;
}

export function listProposals(db: Database, f: { projectId?: Id; projectIds?: Id[]; status?: ProposalStatus; runId?: Id; limit?: number }): Proposal[] {
  const where: string[] = [];
  const args: any[] = [];
  if (f.projectId) { where.push('project_id = ?'); args.push(f.projectId); }
  if (f.projectIds) {
    if (f.projectIds.length === 0) return [];
    where.push(`project_id in (${f.projectIds.map(() => '?').join(',')})`);
    args.push(...f.projectIds);
  }
  if (f.status) { where.push('status = ?'); args.push(f.status); }
  if (f.runId) { where.push('run_id = ?'); args.push(f.runId); }
  const sql = `select * from proposals ${where.length ? `where ${where.join(' and ')}` : ''} order by created_at desc, id desc limit ?`;
  return (db.query(sql).all(...args, f.limit ?? 200) as any[]).map(proposalFromRow);
}

/** 建议执行后能让记忆净减少多少条。 */
export function reductionOf(p: Pick<Proposal, 'kind' | 'memoryIds'>): number {
  switch (p.kind) {
    case 'merge':
    case 'promote':
      return Math.max(0, p.memoryIds.length - 1);
    case 'delete':
    case 'expire':
      return 1;
    default:
      return 0;
  }
}
