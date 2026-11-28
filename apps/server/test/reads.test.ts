import { afterEach, expect, test } from 'bun:test';
import { insertMemory } from '../src/memories/store';
import { purgeOldReads } from '../src/reads/retention';
import { newMemory } from './helpers';
import { pipelineServer } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());
const sys = { kind: 'system-ai', role: 'reviewer' } as const;

const entry = (memoryIds: string[], o: Record<string, unknown> = {}) => ({
  sessionKey: 'sess-1', tool: 'claude-code', at: new Date().toISOString(), kind: 'get', memoryIds, reason: '改文件前召回', recallKind: 'pre-edit', ...o,
});

test('B 的 Agent 的读取记录：B 可见、管理员可见、普通成员 A → 403', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const b = await ctx.human('B', 'member');
  const m = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id), sys);
  expect((await b.bot.post('/reads', { projectId: ctx.project.id, entries: [entry([m.id])] })).status).toBe(200);
  const byB = await b.client.get(`/reads?member=${b.agentId}`);
  expect(byB.status).toBe(200);
  expect(byB.body.reads).toHaveLength(1);
  expect(byB.body.reads[0]).toMatchObject({ memberId: b.agentId, sessionKey: 'sess-1', kind: 'get', memoryIds: [m.id], reason: '改文件前召回' });
  expect((await ctx.admin.get(`/reads?member=${b.agentId}`)).body.reads).toHaveLength(1);
  expect((await a.client.get(`/reads?member=${b.agentId}`)).status).toBe(403);
  expect((await b.bot.get('/reads?session=sess-1')).body.reads).toHaveLength(1);
});

test('维护者可看本项目的读取记录', async () => {
  ctx = await pipelineServer();
  const b = await ctx.human('B', 'member');
  const m = await ctx.human('M', 'maintainer');
  await b.bot.post('/reads', { projectId: ctx.project.id, entries: [entry([], { kind: 'search', query: 'SafeArea' })] });
  expect((await m.client.get(`/reads?member=${b.agentId}`)).body.reads).toHaveLength(1);
});

test('上报条目过多或格式错误 → 422', async () => {
  ctx = await pipelineServer();
  const b = await ctx.human('B', 'member');
  const many = Array.from({ length: 501 }, () => entry([]));
  expect((await b.bot.post('/reads', { projectId: ctx.project.id, entries: many })).status).toBe(422);
  expect((await b.bot.post('/reads', { projectId: ctx.project.id, entries: [{ kind: 'nope' }] })).status).toBe(422);
});

test('91 天前的明细被清理，汇总读取次数保留', async () => {
  ctx = await pipelineServer();
  const b = await ctx.human('B', 'member');
  const m = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id), sys);
  const old = new Date(Date.now() - 91 * 86400_000).toISOString();
  await b.bot.post('/reads', { projectId: ctx.project.id, entries: [entry([m.id], { at: old }), entry([m.id], { at: old }), entry([m.id])] });
  const removed = purgeOldReads(ctx.s.db, 90, new Date());
  expect(removed).toBe(2);
  expect((ctx.s.db.query('select count(*) n from read_logs').get() as any).n).toBe(1);
  expect((ctx.s.db.query('select reads_total from memories where id = ?').get(m.id) as any).reads_total).toBe(2);
  const rank = (await b.client.get(`/ranking?scope=project&project=${ctx.project.id}&by=reads&range=all`)).body.items;
  expect(rank[0]).toMatchObject({ id: m.id, value: 3 });
});
