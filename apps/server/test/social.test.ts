import { afterEach, expect, test } from 'bun:test';
import { appendToThread, insertMemory, updateMemory } from '../src/memories/store';
import { favoritesFor } from '../src/social/favorites';
import { inherit, likeStats } from '../src/social/likes';
import { getMember } from '../src/members/repo';
import { newMemory } from './helpers';
import { pipelineServer } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());

const sys = { kind: 'system-ai', role: 'reviewer' } as const;
function active(authorId: string, o: Record<string, unknown> = {}) {
  return insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id, { authorId, ...o } as any), sys);
}

test('Agent 点赞 → 403 HUMAN_ONLY；B 给 B 的 Agent 的记忆点赞 → 403 SAME_PARTY', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const b = await ctx.human('B', 'member');
  const m = active(b.agentId);
  const r1 = await a.bot.post(`/memories/${m.id}/like`);
  expect(r1.status).toBe(403);
  expect(r1.body.code).toBe('HUMAN_ONLY');
  const r2 = await b.client.post(`/memories/${m.id}/like`);
  expect(r2.status).toBe(403);
  expect(r2.body.code).toBe('SAME_PARTY');
  expect((await a.client.post(`/memories/${m.id}/like`)).status).toBe(200);
});

test('点赞、取消、再点赞 → total=1 且历史 3 条；新版本后不清零', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const b = await ctx.human('B', 'member');
  const m = active(b.id);
  await a.client.post(`/memories/${m.id}/like`);
  await a.client.post(`/memories/${m.id}/like`); // 重复点赞不重复记历史
  await a.client.del(`/memories/${m.id}/like`);
  const r = await a.client.post(`/memories/${m.id}/like`);
  expect(r.body.likes.total).toBe(1);
  const row = ctx.s.db.query('select history from likes where memory_id = ? and member_id = ?').get(m.id, a.id) as any;
  expect(JSON.parse(row.history).map((h: any) => h.action)).toEqual(['like', 'unlike', 'like']);
  updateMemory(ctx.s.db, m.id, { title: '新标题' }, 1, sys);
  expect(likeStats(ctx.s.db, m.id).total).toBe(1);
  expect((await a.client.get(`/memories/${m.id}`)).body.likes.total).toBe(1);
});

test('inherit：两条各有 A 的赞 → total 计 A 一次；inherited 统计来自合并来源的人', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const c = await ctx.human('C', 'member');
  const b = await ctx.human('B', 'member');
  const m1 = active(b.id);
  const m2 = active(b.id, { title: '另一条' });
  await a.client.post(`/memories/${m1.id}/like`);
  await a.client.post(`/memories/${m2.id}/like`);
  await c.client.post(`/memories/${m1.id}/like`);
  inherit(ctx.s.db, [m1.id], m2.id);
  const st = likeStats(ctx.s.db, m2.id);
  expect(st.total).toBe(2);
  expect(st.inherited).toBe(1);
  expect(st.likers.map((l) => l.name).sort()).toEqual(['A', 'C']);
});

test('B 收藏后 favoritesFor(B 的 Agent) 含该记忆；取消后不含', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const b = await ctx.human('B', 'member');
  const m = active(a.id);
  expect((await b.client.post(`/memories/${m.id}/favorite`)).status).toBe(200);
  const bot = getMember(ctx.s.db, b.agentId)!;
  expect(favoritesFor(ctx.s.db, bot, ctx.project.id).map((e) => e.id)).toEqual([m.id]);
  expect((await b.bot.get(`/favorites?project=${ctx.project.id}`)).body.entries.map((e: any) => e.id)).toEqual([m.id]);
  await b.client.del(`/memories/${m.id}/favorite`);
  expect(favoritesFor(ctx.s.db, bot, ctx.project.id)).toEqual([]);
});

test('反馈：记录并计入质量分；同一人同一天同一值只计一次；未知值 → 422', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const b = await ctx.human('B', 'member');
  const m = active(b.id);
  expect((await a.bot.post(`/memories/${m.id}/feedback`, { value: 'useful' })).status).toBe(200);
  await a.bot.post(`/memories/${m.id}/feedback`, { value: 'useful' });
  await a.bot.post(`/memories/${m.id}/feedback`, { value: 'wrong', reason: '版本不对' });
  expect((ctx.s.db.query("select count(*) n from feedback where memory_id = ? and value = 'useful'").get(m.id) as any).n).toBe(1);
  expect((await a.bot.post(`/memories/${m.id}/feedback`, { value: 'great' })).status).toBe(422);
  const hit = (await a.bot.get(`/search?project=${ctx.project.id}&q=SafeArea`)).body.hits[0];
  expect(hit.entry.quality).toBe(0);
});

test('排行 by=likes range=week：只计本周的赞并正确排序', async () => {
  ctx = await pipelineServer();
  const [a, b, c] = [await ctx.human('A', 'member'), await ctx.human('B', 'member'), await ctx.human('C', 'member')];
  const author = await ctx.human('W', 'member');
  const old = active(author.id, { title: '旧的' });
  const top = active(author.id, { title: '最热' });
  const mid = active(author.id, { title: '一般' });
  for (const x of [a, b, c]) await x.client.post(`/memories/${old.id}/like`);
  ctx.s.db.run("update likes set history = json_replace(history, '$[0].at', '2020-01-01T00:00:00.000Z') where memory_id = ?", [old.id]);
  for (const x of [a, b]) await x.client.post(`/memories/${top.id}/like`);
  await c.client.post(`/memories/${mid.id}/like`);
  const week = (await a.client.get(`/ranking?scope=project&project=${ctx.project.id}&by=likes&range=week`)).body.items;
  expect(week.map((i: any) => i.title)).toEqual(['最热', '一般']);
  expect(week[0].value).toBe(2);
  const all = (await a.client.get(`/ranking?scope=project&project=${ctx.project.id}&by=likes&range=all`)).body.items;
  expect(all.map((i: any) => i.title)).toEqual(['旧的', '最热', '一般']);
});

test('POST /memories/:id/reject：维护者驳回待审核记忆 → 回收站并关闭事件', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const m = await ctx.human('M', 'maintainer');
  const cap = await ctx.capture(a.bot);
  expect((await a.client.post(`/memories/${cap.body.memoryId}/reject`, {})).status).toBe(403);
  const r = await m.client.post(`/memories/${cap.body.memoryId}/reject`, { note: '重复' });
  expect(r.body.memory.status).toBe('recycled');
  expect((ctx.s.db.query('select status from events where memory_id = ?').get(cap.body.memoryId) as any).status).toBe('resolved');
});

test('问题线：每次经历显示自己的点赞，整条线累计同一个人只算一次', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const b = await ctx.human('B', 'member');
  const c = await ctx.human('C', 'member');
  const m1 = active(c.id, { title: '第一次' });
  const m2 = active(c.id, { title: '第二次' });
  const tid = appendToThread(ctx.s.db, m1.id, null);
  appendToThread(ctx.s.db, m2.id, tid);
  await a.client.post(`/memories/${m1.id}/like`);
  await a.client.post(`/memories/${m2.id}/like`);
  await b.client.post(`/memories/${m2.id}/like`);
  const r = await a.client.get(`/memories/${m2.id}`);
  expect(r.body.thread.map((x: any) => [x.title, x.likes])).toEqual([['第一次', 1], ['第二次', 2]]);
  expect(r.body.threadLikes).toBe(2);
});
