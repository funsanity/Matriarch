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
