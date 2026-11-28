import { afterEach, expect, test } from 'bun:test';
import { startTestServer, type TestServer } from './helpers';

let s: TestServer;
afterEach(() => s?.stop());

const post = (url: string, body: unknown, token?: string) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

test('admin/7410 登录成功且标记使用默认密码', async () => {
  s = await startTestServer();
  const r = await post(`${s.url}/api/v1/auth/login`, { name: 'admin', password: '7410' });
  expect(r.status).toBe(200);
  const body = await r.json();
  expect(typeof body.token).toBe('string');
  expect(body.member.usingDefaultPassword).toBe(true);
  expect(r.headers.get('set-cookie')).toContain('mx_session=');
});

test('错误密码 401', async () => {
  s = await startTestServer();
  const r = await post(`${s.url}/api/v1/auth/login`, { name: 'admin', password: 'nope' });
  expect(r.status).toBe(401);
  expect((await r.json()).code).toBe('UNAUTHENTICATED');
});

test('改密码后默认密码标志变 false，旧密码失效', async () => {
  s = await startTestServer();
  const token = await s.login('admin', '7410');
  const r = await post(`${s.url}/api/v1/auth/password`, { oldPassword: '7410', newPassword: 'better-pass' }, token);
  expect(r.status).toBe(200);
  const me = await (await fetch(`${s.url}/api/v1/me`, { headers: { authorization: `Bearer ${token}` } })).json();
  expect(me.member.usingDefaultPassword).toBe(false);
  expect((await post(`${s.url}/api/v1/auth/login`, { name: 'admin', password: '7410' })).status).toBe(401);
});

test('handoff 码一次性，60 秒后失效', async () => {
  s = await startTestServer();
  const token = await s.login('admin', '7410');
  const h1 = await (await post(`${s.url}/api/v1/auth/handoff`, { to: '/memories' }, token)).json();
  const r1 = await fetch(h1.url, { redirect: 'manual' });
  expect(r1.status).toBe(302);
  expect(r1.headers.get('location')).toBe('/memories');
  expect(r1.headers.get('set-cookie')).toContain('mx_session=');
  expect((await fetch(h1.url, { redirect: 'manual' })).status).toBe(401);

  const h2 = await (await post(`${s.url}/api/v1/auth/handoff`, {}, token)).json();
  s.advance(61_000);
  expect((await fetch(h2.url, { redirect: 'manual' })).status).toBe(401);
});

test('handoff 的 to 只允许站内路径', async () => {
  s = await startTestServer();
  const token = await s.login('admin', '7410');
  const h = await (await post(`${s.url}/api/v1/auth/handoff`, { to: 'https://evil.example' }, token)).json();
  const r = await fetch(h.url, { redirect: 'manual' });
  expect(r.headers.get('location')).toBe('/');
});

test('无令牌访问 /me 401；Cookie 可认证', async () => {
  s = await startTestServer();
  expect((await fetch(`${s.url}/api/v1/me`)).status).toBe(401);
  const token = await s.login('admin', '7410');
  const r = await fetch(`${s.url}/api/v1/me`, { headers: { cookie: `mx_session=${token}` } });
  expect(r.status).toBe(200);
});

test('被停用成员令牌 401', async () => {
  s = await startTestServer();
  const token = await s.login('admin', '7410');
  s.db.run("update members set disabled = 1 where name = 'admin'");
  expect((await fetch(`${s.url}/api/v1/me`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
});

test('会话令牌 30 天后失效', async () => {
  s = await startTestServer();
  const token = await s.login('admin', '7410');
  s.advance(31 * 24 * 3600 * 1000);
  expect((await fetch(`${s.url}/api/v1/me`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
});

const login = (name: string, password: string) => post(`${s.url}/api/v1/auth/login`, { name, password });

test('同一用户名连续 5 次密码错误 → 第 6 次即使密码正确也 429，10 分钟后可登录', async () => {
  s = await startTestServer();
  for (let i = 0; i < 5; i++) expect((await login('admin', 'nope')).status).toBe(401);
  const locked = await login('admin', '7410');
  expect(locked.status).toBe(429);
  expect((await locked.json()).code).toBe('TOO_MANY_ATTEMPTS');
  s.advance(9 * 60_000);
  expect((await login('admin', '7410')).status).toBe(429);
  s.advance(61_000);
  expect((await login('admin', '7410')).status).toBe(200);
});

test('成功登录清零失败计数；不存在的用户名同样计数', async () => {
  s = await startTestServer();
  for (let i = 0; i < 4; i++) await login('admin', 'nope');
  expect((await login('admin', '7410')).status).toBe(200);
  for (let i = 0; i < 4; i++) expect((await login('admin', 'nope')).status).toBe(401);
  expect((await login('admin', '7410')).status).toBe(200);
  for (let i = 0; i < 5; i++) expect((await login('ghost', 'nope')).status).toBe(401);
  expect((await login('ghost', 'nope')).status).toBe(429);
});

test('同一 IP 连续 5 次失败（不同用户名）→ 锁定该 IP', async () => {
  s = await startTestServer();
  for (let i = 0; i < 5; i++) expect((await login(`ghost-${i}`, 'nope')).status).toBe(401);
  expect((await login('admin', '7410')).status).toBe(429);
  s.advance(10 * 60_000 + 1);
  expect((await login('admin', '7410')).status).toBe(200);
});

test('IP 取不到时只按用户名限速', async () => {
  const { createApp } = await import('../src/app');
  s = await startTestServer();
  const app = createApp(s.deps); // 不经 Bun.serve：没有连接信息
  const call = (name: string, password: string) =>
    app.fetch(new Request('http://x/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, password }) }));
  for (let i = 0; i < 5; i++) expect((await call(`ghost-${i}`, 'nope')).status).toBe(401);
  expect((await call('admin', '7410')).status).toBe(200);
  for (let i = 0; i < 5; i++) await call('admin', 'nope');
  expect((await call('admin', '7410')).status).toBe(429);
});

test('改密码后吊销该成员其他会话，当前会话保留', async () => {
  s = await startTestServer();
  const current = await s.login('admin', '7410');
  const other = await s.login('admin', '7410');
  const me = (t: string) => fetch(`${s.url}/api/v1/me`, { headers: { authorization: `Bearer ${t}` } });
  expect((await post(`${s.url}/api/v1/auth/password`, { oldPassword: '7410', newPassword: 'better-pass' }, current)).status).toBe(200);
  expect((await me(other)).status).toBe(401);
  expect((await me(current)).status).toBe(200);
});
