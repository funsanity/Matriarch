import { afterEach, expect, test } from 'bun:test';
import { createApp } from '../../src/app';
import { openDb } from '../../src/db/index';
import { seed } from '../../src/db/seed';
import { serveOptions } from '../../src/web';

let server: ReturnType<typeof Bun.serve> | null = null;
afterEach(() => server?.stop(true));

test('管理后台：/ 与前端路径返回 index.html，/api 仍是 JSON', async () => {
  const db = openDb(':memory:');
  seed(db);
  const app = createApp({ db, now: () => new Date(), publicUrl: '' });
  server = Bun.serve({ port: 0, ...serveOptions(app, false) });
  const base = `http://localhost:${server.port}`;
  for (const p of ['/', '/memories', '/events', '/memories/abc']) {
    const r = await fetch(base + p);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/html');
    expect(await r.text()).toContain('id="root"');
  }
  const api = await fetch(`${base}/api/v1/nope`);
  expect(api.status).toBe(404);
  expect((await api.json()).code).toBe('NOT_FOUND');
  const me = await fetch(`${base}/api/v1/me`);
  expect(me.status).toBe(401);
}, 30000);

test('等模型的 API 写请求（超过服务器空闲超时）不会被断开', async () => {
  const { Hono } = await import('hono');
  const app = new Hono();
  app.post('/api/v1/slow', async (c) => {
    await Bun.sleep(9000);
    return c.json({ ok: true });
  });
  server = Bun.serve({ port: 0, ...serveOptions(app as any, false), idleTimeout: 1 });
  const r = await fetch(`http://localhost:${server.port}/api/v1/slow`, { method: 'POST' });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ ok: true });
}, 30000);
