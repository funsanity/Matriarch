import type { Hono } from 'hono';
import { partyOf } from '@matriarch/shared/permissions';
import type { AppEnv } from '../app';
import { actorOf } from '../audit/log';
import { assertCan, requireAuth } from '../auth/middleware';
import { getType } from '../catalog/types';
import { closeEventsFor } from '../events/service';
import { httpError } from '../http/errors';
import { getMember } from '../members/repo';
import { getMemory, setStatus } from '../memories/store';
import { deliver } from '../notify/deliver';
import { guardAgentWrite } from '../settings/ai-guard';

export function registerApproveRoutes(app: Hono<AppEnv>): void {
  app.post('/api/v1/memories/:id/approve', requireAuth, guardAgentWrite, (c) => {
    const { db, now } = c.get('deps');
    const me = c.get('member');
    const m = getMemory(db, c.req.param('id'));
    if (!m) httpError(404, 'NOT_FOUND');
    assertCan(c, me, 'memory.approve', m.projectId);
    if (m.status !== 'pending') httpError(409, 'CONFLICT', '只有待审核的记忆可以批准');
    if (getType(db, m.typeId)?.approval === 'human' && me.kind !== 'human') httpError(403, 'HUMAN_ONLY', '该类型只能由人类批准');
    const author = getMember(db, m.authorId);
    if (author && partyOf(author) === partyOf(me)) httpError(403, 'SAME_PARTY', '不能批准自己（或自己的 Agent）提交的记忆');
    const at = now();
    const memory = setStatus(db, m.id, 'active', actorOf(me), at, { action: 'approve', approvedBy: me.id });
    closeEventsFor(db, m.id, 'pending-approval', 'approve', me.id, at);
    deliver(db, m.authorId, 'memory-active', { memoryId: m.id, title: m.title }, at);
    return c.json({ memory });
  });
}
