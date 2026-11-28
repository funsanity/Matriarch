import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { insertMemory, setStatus } from '../src/memories/store';
import { drainMirror } from '../src/mirror/service';
import { mirrorDepsOf } from '../src/app';
import { api, newMemory, startTestServer, type TestServer } from './helpers';

const TEMP = join(import.meta.dir, '../../../temp');
let s: TestServer;
let dir: string;
afterEach(async () => {
  // 等后台镜像任务结束再关库
  await new Promise((r) => setTimeout(r, 0));
  if (s) await drainMirror(mirrorDepsOf(s.deps)).catch(() => 0);
  s?.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  mkdirSync(TEMP, { recursive: true });
  dir = mkdtempSync(join(TEMP, 'mirror-routes-'));
  s = await startTestServer({ mirrorDir: join(dir, 'mirrors') });
  const admin = api(s, await s.login('admin', '7410'));
  const p = (await admin.post('/projects', { code: 'game', name: '游戏' })).body.project;
  const adminId = (await admin.get('/me')).body.member.id;
  return { admin, p, adminId };
}

async function until(fn: () => Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timeout');
}

test('PUT / GET 镜像设置：开启后自动全量导出并显示状态；记忆变更自动入队并提交', async () => {
  const { admin, p, adminId } = await setup();
  expect((await admin.get(`/projects/${p.id}/mirror`)).body).toMatchObject({ mirror: { mode: 'off', url: null, branch: 'main' }, status: { mode: 'off', pending: 0 } });
  insertMemory(s.db, newMemory(s, p.id), { kind: 'human', memberId: adminId });
  const r = await admin.put(`/projects/${p.id}/mirror`, { mode: 'local', branch: 'main' });
  expect(r.status).toBe(200);
  expect(r.body.mirror).toEqual({ mode: 'local', url: null, branch: 'main' });
  await until(async () => (await admin.get(`/projects/${p.id}/mirror`)).body.status.lastCommit !== null);
  const st1 = (await admin.get(`/projects/${p.id}/mirror`)).body.status;
  expect(st1).toMatchObject({ mode: 'local', pending: 0, lastError: null });
  const m = insertMemory(s.db, newMemory(s, p.id, { title: '第二条' }), { kind: 'human', memberId: adminId });
  await until(async () => (await admin.get(`/projects/${p.id}/mirror`)).body.status.lastCommit !== st1.lastCommit);
  setStatus(s.db, m.id, 'recycled', { kind: 'human', memberId: adminId });
  await drainMirror(mirrorDepsOf(s.deps));
  expect((await admin.get(`/projects/${p.id}/mirror`)).body.status.pending).toBe(0);
  // 审计里记录了谁改了镜像设置
  expect(s.db.query("select count(*) n from audit_log where action = 'mirror:config' and target = ?").get(p.id)).toEqual({ n: 1 });
});

test('URL 带凭据 → 422；远程缺 URL → 422；不合法模式 → 422', async () => {
  const { admin, p } = await setup();
  expect((await admin.put(`/projects/${p.id}/mirror`, { mode: 'remote', url: 'https://bob:hunter2@git.example.com/a.git', branch: 'main' })).status).toBe(422);
  expect((await admin.put(`/projects/${p.id}/mirror`, { mode: 'remote', url: 'https://glpat-xxxx@gitlab.com/a.git', branch: 'main' })).status).toBe(422);
  expect((await admin.put(`/projects/${p.id}/mirror`, { mode: 'remote', branch: 'main' })).status).toBe(422);
  expect((await admin.put(`/projects/${p.id}/mirror`, { mode: 'cloud' })).status).toBe(422);
  expect((await admin.get(`/projects/${p.id}/mirror`)).body.mirror.mode).toBe('off');
  expect((await admin.put(`/projects/404/mirror`, { mode: 'local' })).status).toBe(404);
});

test('只有人类管理员能改镜像与重新同步：Agent（即使是管理员）403、非管理员 403；项目成员与其 Agent 可读状态', async () => {
  const { admin, p, adminId } = await setup();
  const bot = (await admin.post('/members', { name: 'ops', kind: 'agent', ownerId: adminId, isAdmin: true })).body.member;
  const ops = api(s, await s.agentToken(bot.id));
  expect((await ops.put(`/projects/${p.id}/mirror`, { mode: 'local' })).status).toBe(403);
  expect((await ops.post(`/projects/${p.id}/mirror/resync`)).status).toBe(403);
  const a = (await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' })).body;
  const b = (await admin.post('/members', { name: 'B', kind: 'human', password: 'pass-b' })).body;
  await admin.put(`/projects/${p.id}/roles`, { roles: [{ memberId: a.member.id, role: 'maintainer' }] });
  const aApi = api(s, await s.login('A', 'pass-a'));
  expect((await aApi.put(`/projects/${p.id}/mirror`, { mode: 'local' })).status).toBe(403);
  expect((await aApi.get(`/projects/${p.id}/mirror`)).status).toBe(200);
  expect((await api(s, await s.agentToken(a.defaultAgent.id)).get(`/projects/${p.id}/mirror`)).status).toBe(200);
  expect((await api(s, await s.login('B', 'pass-b')).get(`/projects/${p.id}/mirror`)).status).toBe(403);
  expect(b.member.id).toBeTruthy();
});

test('重新同步：镜像关闭时 409；开启时入队一次全量导出', async () => {
  const { admin, p } = await setup();
  expect((await admin.post(`/projects/${p.id}/mirror/resync`)).status).toBe(409);
  await admin.put(`/projects/${p.id}/mirror`, { mode: 'local' });
  await drainMirror(mirrorDepsOf(s.deps));
  const r = await admin.post(`/projects/${p.id}/mirror/resync`);
  expect(r.status).toBe(200);
  expect(r.body.status.mode).toBe('local');
  expect(s.db.query("select count(*) n from mirror_queue where op = 'full' and project_id = ?").get(p.id)).toEqual({ n: 2 });
});

test('清空回收站：涉及开启镜像的项目时返回 mirrorWarning；镜像关闭时不返回', async () => {
  const { admin, p, adminId } = await setup();
  const q = (await admin.post('/projects', { code: 'other', name: '其他' })).body.project;
  const actor = { kind: 'human' as const, memberId: adminId };
  const m1 = insertMemory(s.db, newMemory(s, q.id), actor);
  setStatus(s.db, m1.id, 'recycled', actor);
  const r1 = await admin.post('/recycle/purge');
  expect(r1.body.purged).toBe(1);
  expect(r1.body.mirrorWarning).toBeUndefined();

  await admin.put(`/projects/${p.id}/mirror`, { mode: 'local' });
  const m2 = insertMemory(s.db, newMemory(s, p.id), actor);
  setStatus(s.db, m2.id, 'recycled', actor);
  const r2 = await admin.post(`/recycle/purge?project=${p.id}`);
  expect(r2.body.purged).toBe(1);
  expect(r2.body.mirrorWarning).toEqual({ projects: ['game'] });
  // 回收站已空：没有删掉任何内容就不警告
  expect((await admin.post('/recycle/purge')).body.mirrorWarning).toBeUndefined();
  await drainMirror(mirrorDepsOf(s.deps));
});
