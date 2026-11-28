import { afterEach, beforeEach, expect, test } from 'bun:test';
import { writeJson } from '../../src/local/fs';
import { inboxFile } from '../../src/local/sync';
import { saveProfile } from '../../src/config/profiles';
import { writeBinding } from '../../src/config/binding';
import { startUi, type UiServer } from '../../src/ui/server';
import { tempHome } from '../local-helpers';

const t = tempHome('ui-local');
let upstream: ReturnType<typeof Bun.serve>;
let seen: { method: string; path: string; auth: string | null }[] = [];
let ui: UiServer | null = null;

beforeEach(() => {
  t.setup();
  seen = [];
  upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const u = new URL(req.url);
      seen.push({ method: req.method, path: u.pathname + u.search, auth: req.headers.get('authorization') });
      if (u.pathname === '/api/v1/projects') return Response.json({ projects: [{ id: 'P1', code: 'game', name: '游戏' }] });
      return Response.json({ code: 'NOT_FOUND', message: 'nope' }, { status: 404 });
    },
  });
  saveProfile({ name: 'me', server: `http://127.0.0.1:${upstream.port}`, kind: 'human', memberId: 'U1', token: 'tok-human' });
  writeBinding(t.repo, { project: 'game', profile: 'me' });
});
afterEach(() => {
  ui?.stop();
  ui = null;
  upstream.stop(true);
  t.teardown();
});

const call = (path: string, init: RequestInit = {}, token = ui!.token) =>
  fetch(`http://127.0.0.1:${ui!.port}${path}`, { ...init, headers: { 'x-matriarch-local': token, 'content-type': 'application/json', ...(init.headers ?? {}) } });

test('matriarch ui 只绑定 127.0.0.1', async () => {
  ui = await startUi({ cwd: t.repo, port: 0, open: false });
  expect(ui.hostname).toBe('127.0.0.1');
  expect(ui.url.startsWith(`http://127.0.0.1:${ui.port}/`)).toBe(true);
  expect(ui.url).toContain(`#t=${ui.token}`);
});

test('本地 API 拒绝错误 Host 或缺令牌头的请求', async () => {
  ui = await startUi({ cwd: t.repo, port: 0, open: false });
  expect((await call('/local/context')).status).toBe(200);
  expect((await call('/local/context', {}, 'wrong')).status).toBe(403);
  expect((await fetch(`http://127.0.0.1:${ui.port}/local/context`)).status).toBe(403);
  expect((await call('/local/context', { headers: { host: `evil.example:${ui.port}` } })).status).toBe(403);
  const ctx = await (await call('/local/context')).json();
  expect(ctx).toMatchObject({ project: 'game', profile: { name: 'me', kind: 'human' } });
  expect(JSON.stringify(ctx)).not.toContain('tok-human');
});

test('端口被占用时递增', async () => {
  const blocker = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('x') });
  ui = await startUi({ cwd: t.repo, port: blocker.port, open: false });
  expect(ui.port).toBe(blocker.port! + 1);
  blocker.stop(true);
});

test('代理到服务端时附档案令牌', async () => {
  ui = await startUi({ cwd: t.repo, port: 0, open: false });
  const r = await call('/local/api/projects');
  expect(r.status).toBe(200);
  expect((await r.json()).projects[0].code).toBe('game');
  expect(seen.at(-1)).toMatchObject({ method: 'GET', path: '/api/v1/projects', auth: 'Bearer tok-human' });
});

test('退回候选"存为个人记忆"：个人记忆多一条，且没有任何服务端写请求', async () => {
  writeJson(inboxFile(), [{
    id: 'N1', seq: 1, kind: 'returned-to-author', createdAt: new Date().toISOString(), readAt: null, profile: 'me', project: 'game',
    payload: { score: 60, comments: '验证不足', candidate: { title: '退回的候选', summary: 's', body: { problem: 'p', cause: '', attempts: '', solution: 'x', verification: '本地跑过', limits: '' }, evidence: [] } },
  }]);
  ui = await startUi({ cwd: t.repo, port: 0, open: false });
  expect((await (await call('/local/personal')).json()).memories).toHaveLength(0);
  const r = await call('/local/inbox/N1/save', { method: 'POST', body: '{}' });
  expect(r.status).toBe(200);
  const list = (await (await call('/local/personal')).json()).memories;
  expect(list).toHaveLength(1);
  expect(list[0].title).toBe('退回的候选');
  expect(seen.filter((x) => x.method !== 'GET')).toHaveLength(0);
});

test('页面本身不需要令牌即可加载', async () => {
  ui = await startUi({ cwd: t.repo, port: 0, open: false });
  const r = await fetch(`http://127.0.0.1:${ui.port}/`);
  expect(r.status).toBe(200);
  expect(await r.text()).toContain('id="root"');
}, 30000);
