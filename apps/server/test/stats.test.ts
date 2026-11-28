import { afterEach, expect, test } from 'bun:test';
import { insertMemory } from '../src/memories/store';
import { stats } from '../src/stats/service';
import { newMemory } from './helpers';
import { pipelineServer } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());
const sys = { kind: 'system-ai', role: 'reviewer' } as const;
const verdict = (o: Record<string, unknown> = {}) => ({ failThenFix: null, avoided: [], missed: [], ...o });

test('report 含 1 个 avoided → stats.avoided=1 且 topUseful 含该记忆；重复上报同一会话不重复计数', async () => {
  ctx = await pipelineServer();
  const b = await ctx.human('B', 'member');
  const m = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id), sys);
  const since = new Date(Date.now() - 86400_000).toISOString();
  const report = { sessionKey: 's1', tool: 'claude-code', projectId: ctx.project.id, verdict: verdict({ avoided: [m.id] }) };
  expect((await b.bot.post('/sessions/report', report)).status).toBe(200);
  await b.bot.post('/sessions/report', report);
  const st = stats(ctx.s.db, { projectId: ctx.project.id, since });
  expect(st.avoided).toBe(1);
  expect(st.topUseful).toEqual([{ id: m.id, title: m.title, avoided: 1 }]);
  expect((ctx.s.db.query('select avoided_total from memories where id = ?').get(m.id) as any).avoided_total).toBe(1);
  const viaApi = (await b.client.get(`/stats?project=${ctx.project.id}&since=${since}`)).body;
  expect(viaApi.avoided).toBe(1);
  expect(viaApi.aiPaused).toBe(false);
});

test('含 missed → 生成 missed-recall 事件；stats.missed 计数', async () => {
  ctx = await pipelineServer();
  const b = await ctx.human('B', 'member');
  const m = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id), sys);
  await b.bot.post('/sessions/report', {
    sessionKey: 's2', tool: 'claude-code', projectId: ctx.project.id,
    verdict: verdict({ missed: [{ memoryId: m.id, at: new Date().toISOString(), errorText: 'TypeError: x' }] }),
  });
  const ev = ctx.s.db.query("select * from events where type = 'missed-recall' and memory_id = ?").get(m.id) as any;
  expect(ev).toBeTruthy();
  expect(JSON.parse(ev.payload).errorText).toBe('TypeError: x');
  expect(stats(ctx.s.db, { projectId: ctx.project.id, since: '2000-01-01' }).missed).toBe(1);
  expect(stats(ctx.s.db, { projectId: ctx.project.id, since: '2000-01-01' }).pendingEvents).toBe(1);
});

test('failThenFix 非空 → 给 Agent 的负责人发 capture-reminder；人类上报则发给本人', async () => {
  ctx = await pipelineServer();
  const b = await ctx.human('B', 'member');
  const fix = { command: 'npm test', errorText: 'FAIL x' };
  await b.bot.post('/sessions/report', { sessionKey: 's3', tool: 'claude-code', projectId: ctx.project.id, verdict: verdict({ failThenFix: fix }) });
  const n = ctx.s.db.query("select * from notifications where kind = 'capture-reminder'").get() as any;
  expect(n.member_id).toBe(b.id);
  expect(JSON.parse(n.payload)).toMatchObject({ sessionKey: 's3', command: 'npm test', errorText: 'FAIL x' });
  await b.client.post('/sessions/report', { sessionKey: 's4', tool: 'cli', projectId: ctx.project.id, verdict: verdict({ failThenFix: fix }) });
  expect((ctx.s.db.query("select count(*) n from notifications where kind = 'capture-reminder' and member_id = ?").get(b.id) as any).n).toBe(2);
});

test('created / netChange：新生效 2 条、删除 1 条 → created=2, netChange=1', async () => {
  ctx = await pipelineServer();
  const m1 = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id), sys);
  insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id, { title: '二' }), sys);
  await ctx.admin.post(`/memories/${m1.id}/delete`);
  const st = stats(ctx.s.db, { projectId: ctx.project.id, since: '2000-01-01' });
  expect(st.created).toBe(2);
  expect(st.netChange).toBe(1);
});

test('mine=1：只统计本人与本人 Agent 的避坑、漏召回与被提醒次数', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const b = await ctx.human('B', 'member');
  const m = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id), sys);
  const pid = ctx.project.id;
  await a.bot.post('/sessions/report', { sessionKey: 'sa', tool: 'claude-code', projectId: pid, verdict: verdict({ avoided: [m.id] }) });
  await b.bot.post('/sessions/report', { sessionKey: 'sb', tool: 'claude-code', projectId: pid, verdict: verdict({ avoided: [m.id] }) });
  const inject = (key: string) => ({ projectId: pid, entries: [{ sessionKey: key, tool: 'claude-code', at: new Date().toISOString(), kind: 'inject', memoryIds: [m.id], reason: '改文件前召回', recallKind: 'pre-edit' }] });
  await a.bot.post('/reads', inject('sa'));
  await a.bot.post('/reads', inject('sa2'));
  await b.bot.post('/reads', inject('sb'));
  const mine = (await a.client.get(`/stats?project=${pid}&mine=1`)).body;
  expect(mine.avoided).toBe(1);
  expect(mine.reminded).toBe(2);
  const all = (await a.client.get(`/stats?project=${pid}`)).body;
  expect(all.avoided).toBe(2);
  expect(all.reminded).toBe(3);
});
