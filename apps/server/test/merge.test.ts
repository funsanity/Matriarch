import { afterEach, expect, test } from 'bun:test';
import { insertMemory } from '../src/memories/store';
import { likeStats } from '../src/social/likes';
import { newMemory } from './helpers';
import { pipelineServer } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());
const sys = { kind: 'system-ai', role: 'reviewer' } as const;

test('合并：来源设为 merged 指向目标，赞被继承；普通成员 → 403；不能合并到自己', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const m = await ctx.human('M', 'maintainer');
  const author = await ctx.human('W', 'member');
  const to = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id, { authorId: author.id }), sys);
  const from = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id, { authorId: author.id, title: '重复' }), sys);
  await a.client.post(`/memories/${from.id}/like`);
  expect((await a.client.post(`/memories/${to.id}/merge`, { fromIds: [from.id] })).status).toBe(403);
  expect((await m.client.post(`/memories/${to.id}/merge`, { fromIds: [to.id] })).status).toBe(422);
  const r = await m.bot.post(`/memories/${to.id}/merge`, { fromIds: [from.id] });
  expect(r.status).toBe(200);
  const src = (await ctx.admin.get(`/memories/${from.id}`)).body.memory;
  expect(src.status).toBe('merged');
  expect(src.mergedInto).toBe(to.id);
  expect(likeStats(ctx.s.db, to.id).total).toBe(1);
  expect((ctx.s.db.query("select count(*) n from audit_log where action = 'merge-source' and target = ?").get(from.id) as any).n).toBe(1);
});
