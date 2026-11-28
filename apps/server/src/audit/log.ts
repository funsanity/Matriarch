import type { Database } from 'bun:sqlite';
import type { Id, Member } from '@matriarch/shared/types';
import { json, newId } from '../db/index';

export type Actor =
  | { kind: 'human' | 'agent'; memberId: Id }
  | { kind: 'system-ai'; role: 'generator' | 'reviewer' | 'curator' | 'type-policy' };

export const actorOf = (m: Member): Actor => ({ kind: m.kind, memberId: m.id });

export interface AuditEntry {
  id: Id;
  at: string;
  actor: Actor;
  action: string;
  target: Id;
  before: unknown;
  after: unknown;
  undoneAt: string | null;
  undoneBy: Actor | null;
}

const auditListeners = new WeakMap<Database, ((e: AuditEntry) => void)[]>();

/** 每写一条审计后回调（抽查抽样用）；在同一事务内执行。 */
export function onAudit(db: Database, fn: (e: AuditEntry) => void): void {
  auditListeners.set(db, [...(auditListeners.get(db) ?? []), fn]);
}

export function audit(
  db: Database,
  entry: { actor: Actor; action: string; target: Id; before: unknown; after: unknown },
  now: Date = new Date(),
): Id {
  const id = newId();
  db.run(
    'insert into audit_log(id, at, actor, actor_kind, action, target, before, after) values (?, ?, ?, ?, ?, ?, ?, ?)',
    [id, now.toISOString(), json.str(entry.actor), entry.actor.kind, entry.action, entry.target, json.str(entry.before), json.str(entry.after)],
  );
  const full: AuditEntry = { id, at: now.toISOString(), ...entry, undoneAt: null, undoneBy: null };
  for (const fn of auditListeners.get(db) ?? []) {
    try {
      fn(full);
    } catch (err) {
      console.error('audit listener failed', err);
    }
  }
  return id;
}

export function auditFromRow(r: any): AuditEntry {
  return {
    id: r.id,
    at: r.at,
    actor: JSON.parse(r.actor),
    action: r.action,
    target: r.target,
    before: json.parse(r.before, null),
    after: json.parse(r.after, null),
    undoneAt: r.undone_at ?? null,
    undoneBy: json.parse(r.undone_by, null),
  };
}

export function getAudit(db: Database, id: Id): AuditEntry | null {
  const r = db.query('select * from audit_log where id = ?').get(id);
  return r ? auditFromRow(r) : null;
}

export function listAudit(db: Database, f: { target?: Id; actorKind?: string; limit?: number; offset?: number }): AuditEntry[] {
  const where: string[] = [];
  const args: any[] = [];
  if (f.target) { where.push('target = ?'); args.push(f.target); }
  if (f.actorKind) { where.push('actor_kind = ?'); args.push(f.actorKind); }
  const sql = `select * from audit_log ${where.length ? `where ${where.join(' and ')}` : ''} order by at desc, id desc limit ? offset ?`;
  return (db.query(sql).all(...args, f.limit ?? 100, f.offset ?? 0) as any[]).map(auditFromRow);
}
