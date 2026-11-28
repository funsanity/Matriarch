import type { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { AppEnv } from '../app';
import { httpError } from '../http/errors';
import { getMember, getMemberByName } from '../members/repo';
import { requireAuth, SESSION_COOKIE } from './middleware';
import { clearLoginFailures, clientIp, isLoginLocked, loginKeys, recordLoginFailure } from './login-limit';
import { consumeHandoff, HANDOFF_TTL_MS, issueToken, revokeMemberTokens, revokeToken, SESSION_TTL_MS } from './tokens';

const LoginBody = z.object({ name: z.string().min(1), password: z.string().min(1) });
const PasswordBody = z.object({ oldPassword: z.string(), newPassword: z.string().min(4) });
const HandoffBody = z.object({ to: z.string().optional() });

const safePath = (to: string | undefined) => (to && to.startsWith('/') && !to.startsWith('//') ? to : '/');

export function registerAuthRoutes(app: Hono<AppEnv>): void {
  app.post('/api/v1/auth/login', async (c) => {
    const { db, now } = c.get('deps');
    const body = LoginBody.parse(await c.req.json());
    // 同一用户名或同一 IP 连续失败 5 次锁 10 分钟（锁定期内即使密码正确也拒绝）
    const keys = loginKeys(body.name, clientIp(c));
    if (isLoginLocked(db, keys, now())) httpError(429, 'TOO_MANY_ATTEMPTS', '登录失败次数过多，请 10 分钟后再试');
    const member = getMemberByName(db, body.name);
    const cred = member && (db.query('select password_hash from credentials where member_id = ?').get(member.id) as any);
    if (!member || member.disabled || member.kind !== 'human' || !cred || !(await Bun.password.verify(body.password, cred.password_hash))) {
      recordLoginFailure(db, keys, now());
      httpError(401, 'UNAUTHENTICATED', '账号或密码错误');
    }
    clearLoginFailures(db, keys);
    const token = issueToken(db, member.id, 'session', now(), { ttlMs: SESSION_TTL_MS });
    setCookie(c, SESSION_COOKIE, token, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: SESSION_TTL_MS / 1000 });
    return c.json({ token, member });
  });

  app.post('/api/v1/auth/logout', requireAuth, (c) => {
    revokeToken(c.get('deps').db, c.get('token'));
    setCookie(c, SESSION_COOKIE, '', { path: '/', maxAge: 0 });
    return c.json({ ok: true });
  });

  app.post('/api/v1/auth/password', requireAuth, async (c) => {
    const { db } = c.get('deps');
    const member = c.get('member');
    if (member.kind !== 'human') httpError(422, 'VALIDATION', 'Agent 成员没有密码');
    const body = PasswordBody.parse(await c.req.json());
    const cred = db.query('select password_hash from credentials where member_id = ?').get(member.id) as any;
    if (!cred || !(await Bun.password.verify(body.oldPassword, cred.password_hash))) httpError(403, 'FORBIDDEN', '原密码错误');
    db.run('update credentials set password_hash = ? where member_id = ?', [await Bun.password.hash(body.newPassword), member.id]);
    db.run('update members set using_default_password = 0 where id = ?', [member.id]);
    // 吊销该成员的其他会话（当前会话保留）
    revokeMemberTokens(db, member.id, ['session', 'handoff'], c.get('token'));
    return c.json({ ok: true });
  });

  app.post('/api/v1/auth/handoff', requireAuth, async (c) => {
    const { db, now, publicUrl } = c.get('deps');
    const body = HandoffBody.parse(await c.req.json().catch(() => ({})));
    const code = issueToken(db, c.get('member').id, 'handoff', now(), { ttlMs: HANDOFF_TTL_MS, payload: { to: safePath(body.to) } });
    return c.json({ code, url: `${publicUrl}/api/v1/auth/handoff/${code}` });
  });

  app.get('/api/v1/auth/handoff/:code', (c) => {
    const { db, now } = c.get('deps');
    const resolved = consumeHandoff(db, c.req.param('code'), now());
    const member = resolved && getMember(db, resolved.memberId);
    if (!resolved || !member || member.disabled) httpError(401, 'UNAUTHENTICATED');
    const token = issueToken(db, member.id, 'session', now(), { ttlMs: SESSION_TTL_MS });
    setCookie(c, SESSION_COOKIE, token, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: SESSION_TTL_MS / 1000 });
    return c.redirect(safePath(resolved.payload?.to), 302);
  });
}
