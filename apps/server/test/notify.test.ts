import { afterEach, expect, test } from 'bun:test';
import { insertMemory } from '../src/memories/store';
import { newMemory } from './helpers';
import { pipelineServer } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());
const sys = { kind: 'system-ai', role: 'reviewer' } as const;
const kinds = (memberId: string) =>
  (ctx.s.db.query('select kind from notifications where member_id = ? order by seq').all(memberId) as any[]).map((r) => r.kind);

test('记忆删除后收藏者收到 deleted；静音后不再收到；操作者本人不收到', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const b = await ctx.human('B', 'member');
  const m1 = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id, { authorId: a.id }), sys);
  const m2 = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id, { authorId: a.id, title: '二' }), sys);
  await b.client.post(`/memories/${m1.id}/favorite`);
  await b.client.post(`/memories/${m2.id}/favorite`);
  await ctx.admin.post(`/memories/${m1.id}/delete`);
  expect(kinds(b.id)).toEqual(['deleted']);
  expect(kinds(a.id)).toContain('deleted');
  expect((await b.client.put('/me/mutes', { kinds: ['deleted'] })).status).toBe(200);
  await ctx.admin.post(`/memories/${m2.id}/delete`);
  expect(kinds(b.id)).toEqual(['deleted']);
  const adminId = (ctx.s.db.query("select id from members where name = 'admin'").get() as any).id;
  expect(kinds(adminId)).not.toContain('deleted');
});

test('Agent 作者的通知同时投递给负责人', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const m = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id, { authorId: a.agentId, status: 'pending' }), sys);
  await ctx.admin.post(`/memories/${m.id}/approve`);
  expect(kinds(a.agentId)).toEqual(['memory-active']);
  expect(kinds(a.id)).toEqual(['memory-active']);
});

test('关闭 memory-active 行后作者不再收到', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const cfg = (await ctx.admin.get('/notification-config')).body.config;
  expect(cfg['memory-active']).toEqual({ enabled: true, recipients: ['author'] });
  expect((await ctx.admin.put('/notification-config', { 'memory-active': { enabled: false, recipients: ['author'] } })).status).toBe(200);
  insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id, { authorId: a.id }), sys);
  expect(kinds(a.id)).toEqual([]);
  expect((await a.client.put('/notification-config', {})).status).toBe(403);
});

test('/sync 返回新通知与召回索引增量；用返回的 cursor 再调用为空', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const m = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id, { authorId: a.agentId }), sys);
  const first = (await a.bot.get(`/sync?project=${ctx.project.id}`)).body;
  expect(first.notifications.map((n: any) => n.kind)).toEqual(['memory-active']);
  expect(first.notifications[0].payload.memoryId).toBe(m.id);
  expect(first.recall.upserts.map((e: any) => e.id)).toEqual([m.id]);
  expect(first.pollSeconds).toBe(30);
  expect(first.aiPaused).toBe(false);
  expect(first.budget).toEqual({ perInjectMax: 3, perSessionMax: 12, getMemoryPerSession: 8, bodyMaxChars: 4000 });
  expect(typeof first.cursor).toBe('string');
  const second = (await a.bot.get(`/sync?project=${ctx.project.id}&cursor=${encodeURIComponent(first.cursor)}`)).body;
  expect(second.notifications).toEqual([]);
  expect(second.recall).toEqual({ upserts: [], removed: [] });
  await ctx.admin.post(`/memories/${m.id}/delete`);
  const third = (await a.bot.get(`/sync?project=${ctx.project.id}&cursor=${encodeURIComponent(second.cursor)}`)).body;
  expect(third.recall.removed).toEqual([m.id]);
  expect(third.notifications.map((n: any) => n.kind)).toEqual(['deleted']);
});

test('通知已读；不能标记别人的通知；坏 cursor → 422', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const b = await ctx.human('B', 'member');
  insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id, { authorId: a.id }), sys);
  const n = (await a.client.get(`/sync?project=${ctx.project.id}`)).body.notifications[0];
  expect((await b.client.post(`/notifications/${n.id}/read`)).status).toBe(404);
  expect((await a.client.post(`/notifications/${n.id}/read`)).status).toBe(200);
  expect((ctx.s.db.query('select read_at from notifications where id = ?').get(n.id) as any).read_at).toBeTruthy();
  expect((await a.client.get(`/sync?project=${ctx.project.id}&cursor=garbage`)).status).toBe(422);
});

test('AI 暂停时管理员收到 ai-paused', async () => {
  ctx = await pipelineServer();
  const adminId = (ctx.s.db.query("select id from members where name = 'admin'").get() as any).id;
  const m = await ctx.human('M', 'member');
  await ctx.admin.post('/members', { name: 'Root2', kind: 'human', password: 'pass-r', isAdmin: true });
  const root2 = (ctx.s.db.query("select id from members where name = 'Root2'").get() as any).id;
  await ctx.admin.post('/ai/pause');
  expect(kinds(root2)).toEqual(['ai-paused']);
  expect(kinds(adminId)).toEqual([]);
  expect(kinds(m.id)).toEqual([]);
});
