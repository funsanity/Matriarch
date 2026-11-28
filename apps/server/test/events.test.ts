import { afterEach, expect, test } from 'bun:test';
import { insertMemory } from '../src/memories/store';
import { newMemory } from './helpers';
import { pipelineServer } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());

function active(projectId: string, o: Record<string, unknown> = {}) {
  return insertMemory(ctx.s.db, newMemory(ctx.s, projectId, o as any), { kind: 'system-ai', role: 'reviewer' });
}

test('同一记忆重复上报 evidence-invalid 只产生 1 个未处理事件', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const m = active(ctx.project.id);
  const r1 = await a.bot.post('/events', { type: 'evidence-invalid', memoryId: m.id, payload: { path: 'assets/ui/TopBar.ts' } });
  const r2 = await a.bot.post('/events', { type: 'evidence-invalid', memoryId: m.id, payload: { path: 'assets/ui/TopBar.ts' } });
  expect(r1.status).toBe(200);
  expect(r2.body.id).toBe(r1.body.id);
  expect((ctx.s.db.query("select count(*) n from events where type = 'evidence-invalid' and status = 'open'").get() as any).n).toBe(1);
});

test('员工端只能上报 3 种事件', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const m = active(ctx.project.id);
  expect((await a.bot.post('/events', { type: 'pending-approval', memoryId: m.id, payload: {} })).status).toBe(422);
  expect((await a.bot.post('/events', { type: 'missed-recall', memoryId: m.id, payload: { error: 'x' } })).status).toBe(200);
  expect((await a.bot.post('/events', { type: 'version-mismatch', memoryId: 'nope', payload: {} })).status).toBe(404);
});

test('维护者看不到其他项目的事件；管理员看到全部', async () => {
  ctx = await pipelineServer();
  const m = await ctx.human('M', 'maintainer');
  const other = (await ctx.admin.post('/projects', { code: 'other', name: '其他' })).body.project;
  const mine = active(ctx.project.id);
  const theirs = active(other.id);
  await ctx.admin.post('/events', { type: 'evidence-invalid', memoryId: mine.id, payload: {} });
  await ctx.admin.post('/events', { type: 'evidence-invalid', memoryId: theirs.id, payload: {} });
  const seen = (await m.client.get('/events')).body.events.map((e: any) => e.memoryId);
  expect(seen).toEqual([mine.id]);
  expect((await ctx.admin.get('/events')).body.events).toHaveLength(2);
  expect((await m.client.get(`/events?project=${other.id}`)).body.events).toHaveLength(0);
});

test('resolve recycle 把记忆送进回收站并写审计；普通成员 resolve → 403', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const m = await ctx.human('M', 'maintainer');
  const mem = active(ctx.project.id);
  const ev = (await a.bot.post('/events', { type: 'evidence-invalid', memoryId: mem.id, payload: {} })).body.id;
  expect((await a.client.post(`/events/${ev}/resolve`, { action: 'recycle' })).status).toBe(403);
  const r = await m.client.post(`/events/${ev}/resolve`, { action: 'recycle', note: '文件已删除' });
  expect(r.status).toBe(200);
  expect((await ctx.admin.get(`/memories/${mem.id}`)).body.memory.status).toBe('recycled');
  const audit = ctx.s.db.query("select * from audit_log where target = ? and action = 'delete'").get(mem.id);
  expect(audit).toBeTruthy();
  const row = ctx.s.db.query('select status, resolution, resolved_by from events where id = ?').get(ev) as any;
  expect(row).toEqual({ status: 'resolved', resolution: 'recycle: 文件已删除', resolved_by: m.id });
  expect((await m.client.post(`/events/${ev}/resolve`, { action: 'dismiss' })).status).toBe(409);
});

test('通过事件批准待审核记忆，仍受 SAME_PARTY 约束', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'maintainer');
  const m = await ctx.human('M', 'maintainer');
  const cap = await ctx.capture(a.bot);
  const ev = (ctx.s.db.query("select id from events where type = 'pending-approval' and memory_id = ?").get(cap.body.memoryId) as any).id;
  expect((await a.client.post(`/events/${ev}/resolve`, { action: 'approve' })).body.code).toBe('SAME_PARTY');
  expect((await m.bot.post(`/events/${ev}/resolve`, { action: 'approve' })).status).toBe(200);
  expect((await ctx.admin.get(`/memories/${cap.body.memoryId}`)).body.memory.status).toBe('active');
});

test('reject 待审核记忆 → 回收站；dismiss 只关闭事件', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const m = await ctx.human('M', 'maintainer');
  const cap = await ctx.capture(a.bot);
  const ev = (ctx.s.db.query("select id from events where memory_id = ?").get(cap.body.memoryId) as any).id;
  expect((await m.client.post(`/events/${ev}/resolve`, { action: 'reject', note: '重复' })).status).toBe(200);
  expect((await ctx.admin.get(`/memories/${cap.body.memoryId}`)).body.memory.status).toBe('recycled');
  const rejectAudit = (ctx.s.db.query("select id from audit_log where target = ? and action = 'reject'").get(cap.body.memoryId) as any).id;
  expect((await ctx.admin.post(`/memories/${cap.body.memoryId}/undo/${rejectAudit}`)).body.memory.status).toBe('pending');
  const mem = active(ctx.project.id);
  const ev2 = (await a.bot.post('/events', { type: 'missed-recall', memoryId: mem.id, payload: {} })).body.id;
  expect((await m.client.post(`/events/${ev2}/resolve`, { action: 'dismiss' })).status).toBe(200);
  expect((await ctx.admin.get(`/memories/${mem.id}`)).body.memory.status).toBe('active');
});
