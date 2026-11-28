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

test('GET /reads 附带记忆标题映射', async () => {
  ctx = await pipelineServer();
  const b = await ctx.human('B', 'member');
  const m = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id), sys);
  await b.bot.post('/reads', { projectId: ctx.project.id, entries: [entry([m.id])] });
  const r = await b.client.get(`/reads?member=${b.agentId}`);
  expect(r.body.titles[m.id]).toBe(m.title);
});

test('GET /memories/:id/reads：谁读过、召回理由、避坑次数；普通成员只看到自己和自己 Agent 的', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const b = await ctx.human('B', 'member');
  const m = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id), sys);
  await a.bot.post('/reads', { projectId: ctx.project.id, entries: [entry([m.id], { sessionKey: 'sa' })] });
  await b.bot.post('/reads', { projectId: ctx.project.id, entries: [entry([m.id], { sessionKey: 'sb' })] });
  await b.bot.post('/sessions/report', { projectId: ctx.project.id, sessionKey: 'sb', tool: 'claude-code', verdict: { avoided: [m.id], missed: [], failThenFix: null } });
  const all = await ctx.admin.get(`/memories/${m.id}/reads`);
  expect(all.status).toBe(200);
  expect(all.body.reads).toHaveLength(2);
  expect(all.body.reads[0]).toMatchObject({ reason: '改文件前召回', kind: 'get' });
  expect(typeof all.body.reads[0].memberName).toBe('string');
  expect(all.body.avoided).toBe(1);
  const mine = await a.client.get(`/memories/${m.id}/reads`);
  expect(mine.body.reads).toHaveLength(1);
  expect(mine.body.reads[0].memberId).toBe(a.agentId);
});

test('读取记录与会话报告只接受本项目或公共知识库里本人可读的记忆', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const own = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id), sys);
  const secretProject = (await ctx.admin.post('/projects', { code: 'secret', name: '机密' })).body.project.id;
  const secret = insertMemory(ctx.s.db, newMemory(ctx.s, secretProject, { title: '机密' }), sys);
  expect((await a.bot.post('/reads', { projectId: ctx.project.id, entries: [entry([own.id, secret.id])] })).status).toBe(200);
  const row = ctx.s.db.query('select memory_ids from read_logs').get() as { memory_ids: string };
  expect(JSON.parse(row.memory_ids)).toEqual([own.id]);
  const verdict = { failThenFix: null, avoided: [own.id, secret.id], missed: [{ memoryId: secret.id, at: new Date().toISOString(), errorText: 'x' }] };
  expect((await a.bot.post('/sessions/report', { sessionKey: 's', tool: 'claude-code', projectId: ctx.project.id, verdict })).status).toBe(200);
  const avoided = (id: string) => (ctx.s.db.query('select avoided_total n from memories where id = ?').get(id) as { n: number }).n;
  expect(avoided(own.id)).toBe(1);
  expect(avoided(secret.id)).toBe(0);
  expect(ctx.s.db.query("select count(*) n from events where type = 'missed-recall'").get()).toEqual({ n: 0 });
});
