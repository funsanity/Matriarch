import type { Database } from 'bun:sqlite';
import type { Hono } from 'hono';
import { z } from 'zod';
import { partyOf } from '@matriarch/shared/permissions';
import type { Id, Member, Memory } from '@matriarch/shared/types';
import type { AppEnv } from '../app';
import { actorOf } from '../audit/log';
import { assertCanIn, requireAuth } from '../auth/middleware';
import { getType } from '../catalog/types';
import { closeEventsFor } from '../events/service';
import { httpError } from '../http/errors';
import { getMember } from '../members/repo';
import { getMemory, setStatus } from '../memories/store';
import { deliver } from '../notify/deliver';
import { guardAgentWrite } from '../settings/ai-guard';

/** 批准待审核记忆：human 模式要求人类；拒绝与作者同一责任方。 */
export function approveMemory(db: Database, me: Member, memoryId: Id, now: Date): Memory {
  const m = getMemory(db, memoryId);
  if (!m) httpError(404, 'NOT_FOUND');
  assertCanIn(db, me, 'memory.approve', m.projectId);
  if (m.status !== 'pending') httpError(409, 'CONFLICT', '只有待审核的记忆可以批准');
  if (getType(db, m.typeId)?.approval === 'human' && me.kind !== 'human') httpError(403, 'HUMAN_ONLY', '该类型只能由人类批准');
  const author = getMember(db, m.authorId);
  if (author && partyOf(author) === partyOf(me)) httpError(403, 'SAME_PARTY', '不能批准自己（或自己的 Agent）提交的记忆');
  const memory = setStatus(db, m.id, 'active', actorOf(me), now, { action: 'approve', approvedBy: me.id });
  closeEventsFor(db, m.id, 'pending-approval', 'approve', me.id, now);
  deliver(db, m.authorId, 'memory-active', { memoryId: m.id, title: m.title }, now);
  return memory;
}

/** 驳回待审核记忆：送进回收站（审计 action 'reject'，可撤销）并关闭待审核事件。 */
export function rejectMemory(db: Database, me: Member, memoryId: Id, note: string | undefined, now: Date): Memory {
  const m = getMemory(db, memoryId);
  if (!m) httpError(404, 'NOT_FOUND');
  assertCanIn(db, me, 'memory.approve', m.projectId);
  if (m.status !== 'pending') httpError(409, 'CONFLICT', '只有待审核的记忆可以驳回');
  const memory = setStatus(db, m.id, 'recycled', actorOf(me), now, { action: 'reject' });
  closeEventsFor(db, m.id, 'pending-approval', note?.trim() ? `reject: ${note.trim()}` : 'reject', me.id, now);
  return memory;
}

export function registerApproveRoutes(app: Hono<AppEnv>): void {
  app.post('/api/v1/memories/:id/reject', requireAuth, guardAgentWrite, async (c) => {
    const { db, now } = c.get('deps');
    const body = z.object({ note: z.string().max(2000).optional() }).parse(await c.req.json().catch(() => ({})));
    return c.json({ memory: rejectMemory(db, c.get('member'), c.req.param('id'), body.note, now()) });
  });

  app.post('/api/v1/memories/:id/approve', requireAuth, guardAgentWrite, (c) => {
    const { db, now } = c.get('deps');
    return c.json({ memory: approveMemory(db, c.get('member'), c.req.param('id'), now()) });
  });
}
