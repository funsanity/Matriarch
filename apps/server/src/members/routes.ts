import type { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app';
import { requireAuth, requirePerm } from '../auth/middleware';
import { httpError } from '../http/errors';
import { createMember, getMember, issueAgentToken, listMembers, ownedAgents, rolesOf, updateMember } from './service';

const CreateBody = z.object({
  name: z.string().trim().min(1).max(64),
  kind: z.enum(['human', 'agent']),
  ownerId: z.string().optional(),
  isAdmin: z.boolean().optional(),
  password: z.string().min(4).optional(),
  gitEmails: z.array(z.string().email()).optional(),
});
const PatchBody = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  disabled: z.boolean().optional(),
  isAdmin: z.boolean().optional(),
  gitEmails: z.array(z.string().email()).optional(),
  password: z.string().min(4).optional(),
});
const TokenBody = z.object({ label: z.string().max(64).optional() });

export function registerMemberRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/me', requireAuth, (c) => {
    const { db } = c.get('deps');
    const member = c.get('member');
    return c.json({ member, roles: rolesOf(db, member), ownedAgents: ownedAgents(db, member.id) });
  });

  app.get('/api/v1/members', requireAuth, requirePerm('admin.members'), (c) => c.json({ members: listMembers(c.get('deps').db) }));

  app.post('/api/v1/members', requireAuth, requirePerm('admin.members'), async (c) => {
    const { db, now } = c.get('deps');
    return c.json(createMember(db, CreateBody.parse(await c.req.json()), now()));
  });

  app.patch('/api/v1/members/:id', requireAuth, requirePerm('admin.members'), async (c) => {
    const { db } = c.get('deps');
    return c.json({ member: updateMember(db, c.req.param('id'), PatchBody.parse(await c.req.json())) });
  });

  // 管理员或该 Agent 的负责人可生成令牌（只显示一次）
  app.post('/api/v1/members/:id/tokens', requireAuth, async (c) => {
    const { db, now } = c.get('deps');
    const me = c.get('member');
    const target = getMember(db, c.req.param('id'));
    if (!target) httpError(404, 'NOT_FOUND');
    const isOwner = target.ownerId === me.id && me.kind === 'human';
    if (!(me.isAdmin && !me.disabled) && !isOwner) httpError(403, 'FORBIDDEN');
    const body = TokenBody.parse(await c.req.json().catch(() => ({})));
    return c.json({ token: issueAgentToken(db, target.id, now(), body.label) });
  });
}
