import { afterEach, expect, test } from 'bun:test';
import { pipelineServer } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());

test('A 批准 A 的 Agent 的记忆 → 403 SAME_PARTY；M-bot 批准 approver 模式 → 成功并写审计', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'maintainer');
  const m = await ctx.human('M', 'maintainer');
  const r = await ctx.capture(a.bot);
  expect(r.body.kind).toBe('pending');
  const self = await a.client.post(`/memories/${r.body.memoryId}/approve`);
  expect(self.status).toBe(403);
  expect(self.body.code).toBe('SAME_PARTY');
  const ok = await m.bot.post(`/memories/${r.body.memoryId}/approve`);
  expect(ok.status).toBe(200);
  expect(ok.body.memory.status).toBe('active');
  expect(ok.body.memory.approvedBy).toBe(m.agentId);
  const audit = ctx.s.db.query("select * from audit_log where target = ? and action = 'approve'").get(r.body.memoryId);
  expect(audit).toBeTruthy();
  const ev = ctx.s.db.query("select status from events where type = 'pending-approval' and memory_id = ?").get(r.body.memoryId) as any;
  expect(ev.status).toBe('resolved');
});

test('普通成员不能批准；已生效的不能再批准', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const b = await ctx.human('B', 'member');
  const r = await ctx.capture(a.bot);
  expect((await b.client.post(`/memories/${r.body.memoryId}/approve`)).status).toBe(403);
  expect((await ctx.admin.post(`/memories/${r.body.memoryId}/approve`)).status).toBe(200);
  expect((await ctx.admin.post(`/memories/${r.body.memoryId}/approve`)).status).toBe(409);
});

test('AI 暂停时 Agent 批准 → 423；人类不受影响', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const m = await ctx.human('M', 'maintainer');
  const r = await ctx.capture(a.bot);
  await ctx.admin.post('/ai/pause');
  expect((await m.bot.post(`/memories/${r.body.memoryId}/approve`)).status).toBe(423);
  expect((await m.client.post(`/memories/${r.body.memoryId}/approve`)).status).toBe(200);
});
