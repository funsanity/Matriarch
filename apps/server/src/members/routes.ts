import type { Context, Hono } from 'hono';
import type { Member } from '@matriarch/shared/types';
import { z } from 'zod';
import type { AppEnv } from '../app';
import { requireAuth, requirePerm } from '../auth/middleware';
import { listTokens, revokeTokenById } from '../auth/tokens';
import { httpError } from '../http/errors';
import { guardAgentWrite } from '../settings/ai-guard';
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

/** 本人、该 Agent 的人类负责人或（未停用的）管理员可管理令牌；Agent 管理员不能管理人类成员的令牌。 */
function tokenTarget(c: Context<AppEnv>): Member {
  const { db } = c.get('deps');
  const me = c.get('member');
  const target = getMember(db, c.req.param('id')!);
  if (!target) httpError(404, 'NOT_FOUND');
  const self = target.id === me.id;
  const owner = me.kind === 'human' && target.kind === 'agent' && target.ownerId === me.id;
  const admin = me.isAdmin && !me.disabled && !(me.kind === 'agent' && target.kind === 'human');
  if (!self && !owner && !admin) httpError(403, 'FORBIDDEN');
  return target;
}

export function registerMemberRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/me', requireAuth, (c) => {
    const { db } = c.get('deps');
    const member = c.get('member');
    return c.json({ member, roles: rolesOf(db, member), ownedAgents: ownedAgents(db, member.id) });
  });

  app.get('/api/v1/members', requireAuth, requirePerm('admin.members'), (c) => c.json({ members: listMembers(c.get('deps').db) }));

  app.post('/api/v1/members', requireAuth, requirePerm('admin.members'), guardAgentWrite, async (c) => {
    const { db, now } = c.get('deps');
    const body = CreateBody.parse(await c.req.json());
    // Agent 管理员不能创建人类或管理员，也不能设置密码（否则可借人类身份登录）
    if (c.get('member').kind === 'agent' && (body.kind === 'human' || body.isAdmin || body.password !== undefined)) httpError(403, 'FORBIDDEN', '只有人类管理员可以创建人类或管理员成员');
    return c.json(createMember(db, body, now()));
  });

  app.patch('/api/v1/members/:id', requireAuth, requirePerm('admin.members'), guardAgentWrite, async (c) => {
    const { db } = c.get('deps');
    const patch = PatchBody.parse(await c.req.json());
    if (c.get('member').kind === 'agent') {
      const target = getMember(db, c.req.param('id'));
      if (patch.password !== undefined || patch.isAdmin !== undefined || target?.kind === 'human') httpError(403, 'FORBIDDEN', '只有人类管理员可以修改人类成员、密码或管理员权限');
    }
    return c.json({ member: updateMember(db, c.req.param('id'), patch) });
  });

  // 管理员或该 Agent 的负责人可生成令牌（只显示一次）
  app.post('/api/v1/members/:id/tokens', requireAuth, guardAgentWrite, async (c) => {
    const { db, now } = c.get('deps');
    const me = c.get('member');
    const target = getMember(db, c.req.param('id'));
    if (!target) httpError(404, 'NOT_FOUND');
    const isOwner = target.ownerId === me.id && me.kind === 'human';
    if (!(me.isAdmin && !me.disabled) && !isOwner) httpError(403, 'FORBIDDEN');
    const body = TokenBody.parse(await c.req.json().catch(() => ({})));
    return c.json({ token: issueAgentToken(db, target.id, now(), body.label) });
  });

  // 列出令牌：不返回明文，只有 id、类型、创建时间、最后使用时间
  app.get('/api/v1/members/:id/tokens', requireAuth, (c) => {
    const { db, now } = c.get('deps');
    const target = tokenTarget(c);
    return c.json({ tokens: listTokens(db, target.id, now()) });
  });

  app.delete('/api/v1/members/:id/tokens/:tokenId', requireAuth, guardAgentWrite, (c) => {
    const { db } = c.get('deps');
    const target = tokenTarget(c);
    if (!revokeTokenById(db, target.id, c.req.param('tokenId'))) httpError(404, 'NOT_FOUND');
    return c.json({ ok: true });
  });
}
