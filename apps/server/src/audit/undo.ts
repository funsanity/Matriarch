import type { Database } from 'bun:sqlite';
import type { Id } from '@matriarch/shared/types';
import { httpError } from '../http/errors';
import { getMemory, setStatus } from '../memories/store';
import { getAudit, type Actor } from './log';

const UNDOABLE = new Set(['approve', 'auto-activate', 'delete', 'reject']);

/** 撤销一条审计记录对应的操作（一期：批准、自动生效、删除、驳回）。 */
export function undo(db: Database, auditId: Id, actor: Actor, now: Date = new Date()): void {
  const entry = getAudit(db, auditId);
  if (!entry) httpError(404, 'NOT_FOUND');
  if (entry.undoneAt) httpError(409, 'CONFLICT', '该操作已撤销');
  if (!UNDOABLE.has(entry.action)) httpError(422, 'VALIDATION', `不支持撤销：${entry.action}`);
  const m = getMemory(db, entry.target);
  if (!m) httpError(404, 'NOT_FOUND');
  const after = entry.after as { status: string };
  const before = entry.before as { status: string; approvedBy: string | null };
  if (m.status !== after.status) httpError(409, 'CONFLICT', '记忆状态已变化，不能撤销');
  db.transaction(() => {
    if (entry.action === 'delete' || entry.action === 'reject') {
      setStatus(db, m.id, before.status as any, actor, now, { action: `undo-${entry.action}` });
    } else {
      setStatus(db, m.id, 'pending', actor, now, { action: `undo-${entry.action}`, approvedBy: null });
    }
    db.run('update audit_log set undone_at = ?, undone_by = ? where id = ?', [now.toISOString(), JSON.stringify(actor), auditId]);
  })();
}
