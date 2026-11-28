import type { Database } from 'bun:sqlite';
import type { Id } from '@matriarch/shared/types';
import { httpError } from '../http/errors';
import { restoreVersion, undoGroup, type GroupState } from '../memories/ops';
import { getMemory, setStatus } from '../memories/store';
import { getAudit, type Actor } from './log';

const STATUS_UNDO = new Set(['delete', 'reject', 'expire']);
const CONTENT_UNDO = new Set(['update', 'relearn', 'rollback']);
const UNDOABLE = new Set(['approve', 'auto-activate', 'review-pass', 'merge', 'promote', ...STATUS_UNDO, ...CONTENT_UNDO]);

export const isUndoable = (action: string): boolean => UNDOABLE.has(action);

/** 撤销一条审计记录对应的操作：批准、自动生效、审查通过、删除、驳回、过期、更新、改写、回滚、合并、升级。 */
export function undo(db: Database, auditId: Id, actor: Actor, now: Date = new Date()): void {
  const entry = getAudit(db, auditId);
  if (!entry) httpError(404, 'NOT_FOUND');
  if (entry.undoneAt) httpError(409, 'CONFLICT', '该操作已撤销');
  if (!UNDOABLE.has(entry.action)) httpError(422, 'VALIDATION', `不支持撤销：${entry.action}`);
  db.transaction(() => {
    if (entry.action === 'merge' || entry.action === 'promote') {
      undoGroup(db, entry.action, entry.before as GroupState, entry.after as GroupState, actor, now);
    } else {
      const m = getMemory(db, entry.target);
      if (!m) httpError(404, 'NOT_FOUND');
      if (CONTENT_UNDO.has(entry.action)) {
        const after = entry.after as { version: number };
        const before = entry.before as { version: number };
        if (m.version !== after.version) httpError(409, 'CONFLICT', '记忆已被再次修改，不能撤销');
        restoreVersion(db, m.id, before.version, actor, now, `undo-${entry.action}`);
      } else {
        const after = entry.after as { status: string };
        const before = entry.before as { status: string; approvedBy: string | null };
        if (entry.action === 'review-pass') {
          // 推翻"审查通过"：新记忆进回收站
          if (m.status !== 'pending' && m.status !== 'active') httpError(409, 'CONFLICT', '记忆状态已变化，不能撤销');
          setStatus(db, m.id, 'recycled', actor, now, { action: 'overturn' });
        } else {
          if (m.status !== after.status) httpError(409, 'CONFLICT', '记忆状态已变化，不能撤销');
          if (STATUS_UNDO.has(entry.action)) setStatus(db, m.id, before.status as any, actor, now, { action: `undo-${entry.action}` });
          else setStatus(db, m.id, 'pending', actor, now, { action: `undo-${entry.action}`, approvedBy: null });
        }
      }
    }
    db.run('update audit_log set undone_at = ?, undone_by = ? where id = ?', [now.toISOString(), JSON.stringify(actor), auditId]);
  })();
}
