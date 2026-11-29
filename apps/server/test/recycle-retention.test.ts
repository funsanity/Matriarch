import { afterEach, expect, test } from 'bun:test';
import { getSettings, patchSettings } from '../src/settings/store';
import { getMemory, insertMemory, purgeExpiredRecycled, setStatus } from '../src/memories/store';
import { deleteProject } from '../src/catalog/projects';
import { api, newMemory, startTestServer, type TestServer } from './helpers';

let s: TestServer;
afterEach(() => s?.stop());

const DAY = 86400_000;
const NOW = new Date('2026-11-29T12:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

async function setup() {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const me = (await admin.get('/me')).body.member;
  const actor = { kind: 'human' as const, memberId: me.id };
  const p = (await admin.post('/projects', { code: 'p', name: 'p' })).body.project;
  const recycledAt = (title: string, days: number, projectId = p.id) => {
    const m = insertMemory(s.db, newMemory(s, projectId, { title }), actor, ago(days + 1));
    setStatus(s.db, m.id, 'recycled', actor, ago(days));
    return m.id;
  };
  return { admin, me, actor, p, recycledAt };
}

test('回收站保留天数：默认 15 天；可改；0 表示不自动删除；负数被拒绝', async () => {
  s = await startTestServer();
  expect(getSettings(s.db).recycleRetentionDays).toBe(15);
  expect(patchSettings(s.db, { recycleRetentionDays: 7 }).recycleRetentionDays).toBe(7);
  expect(patchSettings(s.db, { recycleRetentionDays: 0 }).recycleRetentionDays).toBe(0);
  expect(() => patchSettings(s.db, { recycleRetentionDays: -1 })).toThrow();
});

test('超过保留天数的回收站记忆被彻底删除，未超过的、未删除的保留', async () => {
  const { actor, p, recycledAt } = await setup();
  const old = recycledAt('删了 16 天', 16);
  const fresh = recycledAt('删了 14 天', 14);
  const live = insertMemory(s.db, newMemory(s, p.id, { title: '正常记忆' }), actor, ago(100)).id;
  expect(purgeExpiredRecycled(s.db, 15, NOW)).toBe(1);
  expect(getMemory(s.db, old)).toBeNull();
  expect(getMemory(s.db, fresh)!.status).toBe('recycled');
  expect(getMemory(s.db, live)!.status).toBe('active');
});

test('保留天数为 0：不自动删除', async () => {
  const { recycledAt } = await setup();
  const old = recycledAt('删了很久', 400);
  expect(purgeExpiredRecycled(s.db, 0, NOW)).toBe(0);
  expect(getMemory(s.db, old)!.status).toBe('recycled');
});

test('已删除项目的记忆跟随项目（项目可在 30 天内整体恢复），不被单独自动删除', async () => {
  const { admin, p, actor } = await setup();
  const m = insertMemory(s.db, newMemory(s, p.id, { title: '项目里的记忆' }), actor, ago(30));
  deleteProject(s.db, p.id, ago(20));
  expect(purgeExpiredRecycled(s.db, 15, NOW)).toBe(0);
  expect(getMemory(s.db, m.id)!.status).toBe('recycled');
  expect((await admin.post(`/projects/${p.id}/restore`)).status).toBe(200);
});

test('GET /recycle 返回保留天数与每条的自动删除时间（已删除项目的记忆为 null）', async () => {
  const { admin, actor, p, recycledAt } = await setup();
  patchSettings(s.db, { recycleRetentionDays: 10 });
  recycledAt('单条删除', 3);
  const q = (await admin.post('/projects', { code: 'q', name: 'q' })).body.project;
  insertMemory(s.db, newMemory(s, q.id, { title: '随项目删除' }), actor, ago(5));
  deleteProject(s.db, q.id, ago(2));
  const r = await admin.get('/recycle');
  expect(r.body.retentionDays).toBe(10);
  const byTitle = Object.fromEntries(r.body.memories.map((m: any) => [m.title, m]));
  expect(byTitle['单条删除'].autoPurgeAt).toBe(new Date(ago(3).getTime() + 10 * DAY).toISOString());
  expect(byTitle['随项目删除'].autoPurgeAt).toBeNull();
  expect(p.id).toBeTruthy();
});
