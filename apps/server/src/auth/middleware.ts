import type { Database } from 'bun:sqlite';
import type { Context, MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { can } from '@matriarch/shared/permissions';
import type { Id, Member, Permission } from '@matriarch/shared/types';
import type { AppEnv } from '../app';
import { httpError } from '../http/errors';
import { getMember, projectRoleOf } from '../members/repo';
import { resolveToken, touchToken } from './tokens';

export const SESSION_COOKIE = 'mx_session';

export function bearerOf(c: Context): string | null {
  const h = c.req.header('authorization');
  if (h?.startsWith('Bearer ')) return h.slice(7).trim();
  return getCookie(c, SESSION_COOKIE) ?? null;
}

/** 令牌 → 有效成员（agent / session 令牌；成员或其负责人被停用时无效）。 */
export function authenticateToken(db: Database, token: string, now: Date): { member: Member; tokenId: Id } | null {
  const resolved = resolveToken(db, token, now, ['agent', 'session']);
  if (!resolved) return null;
  const member = getMember(db, resolved.memberId);
  if (!member || member.disabled) return null;
  // 负责人被停用时其 Agent 一并失效
  if (member.kind === 'agent' && member.ownerId && getMember(db, member.ownerId)?.disabled !== false) return null;
  return { member, tokenId: resolved.id };
}

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = bearerOf(c);
  if (!token) httpError(401, 'UNAUTHENTICATED');
  const { db, now } = c.get('deps');
  const auth = authenticateToken(db, token, now());
  if (!auth) httpError(401, 'UNAUTHENTICATED');
  touchToken(db, auth.tokenId, now());
  c.set('member', auth.member);
  c.set('token', token);
  await next();
};

/** 校验权限；projectFrom 返回项目 ID（无项目语境时返回 null，只有管理员通过）。 */
export function requirePerm(
  perm: Permission,
  projectFrom?: (c: Context<AppEnv>) => Id | null | Promise<Id | null>,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const member = c.get('member');
    const projectId = projectFrom ? await projectFrom(c) : null;
    assertCan(c, member, perm, projectId);
    await next();
  };
}

export function assertCan(c: Context<AppEnv>, member: Member, perm: Permission, projectId: Id | null): void {
  assertCanIn(c.get('deps').db, member, perm, projectId);
}

/** 不依赖请求上下文的权限断言（服务层使用）。 */
export function assertCanIn(db: Database, member: Member, perm: Permission, projectId: Id | null): void {
  const role = projectId ? projectRoleOf(db, member.id, projectId) : null;
  if (!can(member, perm, role)) {
    const humanOnly = member.kind === 'agent' && can({ ...member, kind: 'human' }, perm, role);
    httpError(403, humanOnly ? 'HUMAN_ONLY' : 'FORBIDDEN');
  }
}
