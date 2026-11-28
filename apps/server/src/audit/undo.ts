import type { Database } from 'bun:sqlite';
import type { Id } from '@matriarch/shared/types';
import { httpError } from '../http/errors';
import { isTeamStandard, restoreVersion, undoGroup, type GroupState } from '../memories/ops';
import { getMemory, setStatus } from '../memories/store';
import { getAudit, type Actor, type AuditEntry } from './log';

const STATUS_UNDO = new Set(['delete', 'reject', 'expire']);
const CONTENT_UNDO = new Set(['update', 'relearn', 'rollback']);
const UNDOABLE = new Set(['approve', 'auto-activate', 'review-pass', 'merge', 'promote', ...STATUS_UNDO, ...CONTENT_UNDO]);

export const isUndoable = (action: string): boolean => UNDOABLE.has(action);

/** 审计记录涉及的记忆（目标与成组操作里的每一条）中有团队标准。 */
function touchesStandard(db: Database, entry: AuditEntry): boolean {
  const ids = new Set<Id>([entry.target]);
  for (const st of [entry.before, entry.after] as (Partial<GroupState> | null)[]) {
    for (const it of st?.items ?? []) ids.add(it.id);
    if (st?.target) ids.add(st.target.id);
    if (st?.created) ids.add(st.created);
  }
  return [...ids].some((id) => {
    const m = getMemory(db, id);
    return !!m && isTeamStandard(db, m);
  });
}

/** 撤销一条审计记录对应的操作：批准、自动生效、审查通过、删除、驳回、过期、更新、改写、回滚、合并、升级。 */
export function undo(db: Database, auditId: Id, actor: Actor, now: Date = new Date()): void {
  const entry = getAudit(db, auditId);
  if (!entry) httpError(404, 'NOT_FOUND');
  if (entry.undoneAt) httpError(409, 'CONFLICT', '该操作已撤销');
  if (!UNDOABLE.has(entry.action)) httpError(422, 'VALIDATION', `不支持撤销：${entry.action}`);
  // 团队标准只能由人类修改或删除：撤销升级（标准进回收站）或撤销任何涉及标准的操作都只能由人类执行
  if (actor.kind !== 'human' && (entry.action === 'promote' || touchesStandard(db, entry))) {
    httpError(403, 'HUMAN_ONLY', '撤销涉及团队标准的操作只能由人类执行');
  }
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
