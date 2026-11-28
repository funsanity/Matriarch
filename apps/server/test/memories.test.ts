import { afterEach, expect, test } from 'bun:test';
import type { Memory } from '@matriarch/shared/types';
import { expireDue, getMemory, insertMemory, onMemoryChanged, appendToThread } from '../src/memories/store';
import { getTypeByName } from '../src/catalog/types';
import { api, newMemory, startTestServer, type TestServer } from './helpers';

let s: TestServer;
afterEach(() => s?.stop());

async function setup() {
  s = await startTestServer();
  const adminToken = await s.login('admin', '7410');
  const admin = api(s, adminToken);
  const p = (await admin.post('/projects', { code: 'p', name: 'p' })).body.project;
  const adminId = (await admin.get('/me')).body.member.id;
  const actor = { kind: 'human' as const, memberId: adminId };
  return { admin, p, actor, adminId };
}

test('更新带旧版本号 → 409；三次修改后版本表有 4 条（含创建）', async () => {
  const { admin, p, actor } = await setup();
  const m = insertMemory(s.db, newMemory(s, p.id), actor, new Date());
  for (let v = 1; v <= 3; v++) {
    const r = await admin.patch(`/memories/${m.id}`, { baseVersion: v, patch: { summary: `摘要 v${v + 1}` } });
    expect(r.status).toBe(200);
    expect(r.body.memory.version).toBe(v + 1);
  }
  const stale = await admin.patch(`/memories/${m.id}`, { baseVersion: 2, patch: { summary: 'x' } });
  expect(stale.status).toBe(409);
  expect(stale.body.code).toBe('VERSION_CONFLICT');
  expect((s.db.query('select count(*) n from memory_versions where memory_id = ?').get(m.id) as any).n).toBe(4);
});

test('修改时清空验证结果 → 422 VERIFICATION_REQUIRED', async () => {
  const { admin, p, actor } = await setup();
  const m = insertMemory(s.db, newMemory(s, p.id), actor, new Date());
  const r = await admin.patch(`/memories/${m.id}`, { baseVersion: 1, patch: { body: { ...m.body, verification: ' 未验证 ' } } });
  expect(r.status).toBe(422);
  expect(r.body.code).toBe('VERIFICATION_REQUIRED');
});

test('删除 → recycled → 恢复回 active', async () => {
  const { admin, p, actor } = await setup();
  const m = insertMemory(s.db, newMemory(s, p.id), actor, new Date());
  expect((await admin.post(`/memories/${m.id}/delete`)).status).toBe(200);
  expect(getMemory(s.db, m.id)!.status).toBe('recycled');
  expect((await admin.get(`/memories?project=${p.id}&status=active`)).body.memories).toHaveLength(0);
  expect((await admin.post(`/memories/${m.id}/restore`)).status).toBe(200);
  expect(getMemory(s.db, m.id)!.status).toBe('active');
});

test('agent 删除团队标准 → 403 HUMAN_ONLY；人类可以', async () => {
  const { admin, p, actor } = await setup();
  const std = getTypeByName(s.db, '团队标准')!;
  const m = insertMemory(s.db, newMemory(s, p.id, { typeId: std.id }), actor, new Date());
  const meId = (await admin.get('/me')).body.member.id;
  const bot = (await admin.post('/members', { name: 'M-bot', kind: 'agent', ownerId: meId, isAdmin: true })).body.member;
  const botApi = api(s, await s.agentToken(bot.id));
  const r = await botApi.post(`/memories/${m.id}/delete`);
  expect(r.status).toBe(403);
  expect(r.body.code).toBe('HUMAN_ONLY');
  expect((await admin.post(`/memories/${m.id}/delete`)).status).toBe(200);
});

test('撤销批准后状态回 pending 且审计有 undone_at；同一审计撤销两次 → 409', async () => {
  const { admin, p, actor } = await setup();
  const m = insertMemory(s.db, newMemory(s, p.id, { status: 'pending' }), actor, new Date());
  const { setStatus } = await import('../src/memories/store');
  setStatus(s.db, m.id, 'active', actor, new Date(), { action: 'approve', approvedBy: actor.memberId });
  const auditId = (s.db.query("select id from audit_log where action = 'approve' and target = ?").get(m.id) as any).id;
  expect((await admin.post(`/memories/${m.id}/undo/${auditId}`)).status).toBe(200);
  expect(getMemory(s.db, m.id)!.status).toBe('pending');
  expect(getMemory(s.db, m.id)!.approvedBy).toBeNull();
  expect((s.db.query('select undone_at from audit_log where id = ?').get(auditId) as any).undone_at).not.toBeNull();
  expect((await admin.post(`/memories/${m.id}/undo/${auditId}`)).status).toBe(409);
});

test('撤销删除恢复原状态', async () => {
  const { admin, p, actor } = await setup();
  const m = insertMemory(s.db, newMemory(s, p.id, { status: 'pending' }), actor, new Date());
  await admin.post(`/memories/${m.id}/delete`);
  const auditId = (s.db.query("select id from audit_log where action = 'delete' and target = ?").get(m.id) as any).id;
  expect((await admin.post(`/memories/${m.id}/undo/${auditId}`)).status).toBe(200);
  expect(getMemory(s.db, m.id)!.status).toBe('pending');
});

test('GET /memories 默认只返回 active；访客 PATCH → 403；无角色读取 → 403', async () => {
  const { admin, p, actor } = await setup();
  insertMemory(s.db, newMemory(s, p.id), actor, new Date());
  insertMemory(s.db, newMemory(s, p.id, { status: 'pending', title: '待审' }), actor, new Date());
  const list = (await admin.get(`/memories?project=${p.id}`)).body.memories as Memory[];
  expect(list.map((x) => x.status)).toEqual(['active']);
  const v = (await admin.post('/members', { name: 'V', kind: 'human', password: 'pass-v' })).body.member;
  const vApi = api(s, await s.login('V', 'pass-v'));
  expect((await vApi.get(`/memories?project=${p.id}`)).status).toBe(403);
  await admin.put(`/projects/${p.id}/roles`, { roles: [{ memberId: v.id, role: 'visitor' }] });
  expect((await vApi.get(`/memories?project=${p.id}`)).status).toBe(200);
  expect((await vApi.patch(`/memories/${list[0]!.id}`, { baseVersion: 1, patch: { summary: 'x' } })).status).toBe(403);
});

test('访客读取待批准 / 回收站记忆 → 404，列表与检索也不含；项目成员仍可见', async () => {
  const { admin, p, actor } = await setup();
  const active = insertMemory(s.db, newMemory(s, p.id, { title: '刘海屏 生效' }), actor, new Date());
  const pending = insertMemory(s.db, newMemory(s, p.id, { status: 'pending', title: '刘海屏 待审' }), actor, new Date());
  const recycled = insertMemory(s.db, newMemory(s, p.id, { status: 'recycled', title: '刘海屏 已删' }), actor, new Date());
  const v = (await admin.post('/members', { name: 'V', kind: 'human', password: 'pass-v' })).body.member;
  const m = (await admin.post('/members', { name: 'M', kind: 'human', password: 'pass-m' })).body.member;
  await admin.put(`/projects/${p.id}/roles`, { roles: [{ memberId: v.id, role: 'visitor' }, { memberId: m.id, role: 'member' }] });
  const vApi = api(s, await s.login('V', 'pass-v'));
  const mApi = api(s, await s.login('M', 'pass-m'));

  const vList = await vApi.get(`/memories?project=${p.id}&status=active,pending,recycled`);
  expect(vList.status).toBe(200);
  expect(vList.body.memories.map((x: Memory) => x.id)).toEqual([active.id]);
  expect(vList.body.total).toBe(1);
  expect((await vApi.get(`/memories/${active.id}`)).status).toBe(200);
  for (const id of [pending.id, recycled.id]) {
    expect((await vApi.get(`/memories/${id}`)).status).toBe(404);
    expect((await vApi.get(`/memories/${id}/versions`)).status).toBe(404);
  }
  const hits = (await vApi.get(`/search?project=${p.id}&q=刘海屏`)).body.hits.map((h: any) => h.entry.id);
  expect(hits).toEqual([active.id]);

  const mList = await mApi.get(`/memories?project=${p.id}&status=active,pending`);
  expect(mList.body.memories.map((x: Memory) => x.id).sort()).toEqual([active.id, pending.id].sort());
  expect((await mApi.get(`/memories/${pending.id}`)).status).toBe(200);
});

test('过期任务把到期记忆设为 expired 并触发 expired 变更', async () => {
  const { p, actor } = await setup();
  const changes: string[] = [];
  onMemoryChanged(s.db, (_m, change) => changes.push(change));
  const m = insertMemory(s.db, newMemory(s, p.id, { expiresAt: '2026-01-01T00:00:00.000Z' }), actor, new Date('2025-12-01'));
  expect(expireDue(s.db, new Date('2026-02-01'))).toBe(1);
  expect(getMemory(s.db, m.id)!.status).toBe('expired');
  expect(changes).toContain('expired');
});

test('问题线：追加到已有线，新建线', async () => {
  const { p, actor } = await setup();
  const a = insertMemory(s.db, newMemory(s, p.id), actor, new Date());
  const threadId = appendToThread(s.db, a.id, null);
  const b = insertMemory(s.db, newMemory(s, p.id, { title: '第二次经历' }), actor, new Date());
  expect(appendToThread(s.db, b.id, threadId)).toBe(threadId);
  expect(getMemory(s.db, a.id)!.threadId).toBe(threadId);
  expect(getMemory(s.db, b.id)!.threadId).toBe(threadId);
});

test('每次变更递增 change_seq', async () => {
  const { admin, p, actor } = await setup();
  const m = insertMemory(s.db, newMemory(s, p.id), actor, new Date());
  const seq1 = (s.db.query('select change_seq from memories where id = ?').get(m.id) as any).change_seq;
  await admin.patch(`/memories/${m.id}`, { baseVersion: 1, patch: { summary: 'new' } });
  const seq2 = (s.db.query('select change_seq from memories where id = ?').get(m.id) as any).change_seq;
  expect(seq2).toBeGreaterThan(seq1);
});

test('版本快照：GET /memories/:id/versions/:version 返回该版本内容；不存在 → 404', async () => {
  const { admin, p, actor } = await setup();
  const m = insertMemory(s.db, newMemory(s, p.id), actor, new Date());
  await admin.patch(`/memories/${m.id}`, { baseVersion: 1, patch: { summary: '第二版摘要' } });
  const v1 = await admin.get(`/memories/${m.id}/versions/1`);
  expect(v1.status).toBe(200);
  expect(v1.body.version).toBe(1);
  expect(v1.body.snapshot.summary).toBe(m.summary);
  expect((await admin.get(`/memories/${m.id}/versions/2`)).body.snapshot.summary).toBe('第二版摘要');
  expect((await admin.get(`/memories/${m.id}/versions/9`)).status).toBe(404);
});
