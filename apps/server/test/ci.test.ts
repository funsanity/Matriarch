import { afterEach, expect, test } from 'bun:test';
import { diffFor, DIFF, pipelineServer } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());

/** 管理员建的独立 CI Agent（负责人是管理员）：只有它的提交邮箱归属才被信任。 */
async function ciBot() {
  const adminId = (await ctx.admin.get('/me')).body.member.id;
  const bot = (await ctx.admin.post('/members', { name: 'ci-bot', kind: 'agent', ownerId: adminId })).body.member;
  const roles = (await ctx.admin.get(`/projects/${ctx.project.id}/roles`)).body.roles.map((r: any) => ({ memberId: r.memberId, role: r.role }));
  await ctx.admin.put(`/projects/${ctx.project.id}/roles`, { roles: [...roles, { memberId: bot.id, role: 'member' }] });
  const { api } = await import('./helpers');
  return { id: bot.id as string, bot: api(ctx.s, await ctx.s.agentToken(bot.id)) };
}

const submit = (client: any, projectId: string, diff: string, commits: any[]) =>
  client.post('/ci/submit-diff', { projectId, base: 'b0', head: 'h1', diff, commits });

test('同一 diff 先经 /capture 共享，再 submit-diff → skipped', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member', ['a@x.com']);
  expect((await ctx.capture(a.bot)).body.kind).toBe('pending');
  const ci = await ciBot();
  const r = await submit(ci.bot, ctx.project.id, DIFF, [{ sha: 's1', authorEmail: 'a@x.com', message: 'fix', changedLines: 1 }]);
  expect(r.status).toBe(200);
  expect(r.body).toEqual({ skipped: true });
});

test('新 diff → 处理；作者 = 改动行数最多的提交作者', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member', ['a@x.com']);
  const b = await ctx.human('B', 'member', ['b@x.com']);
  const ci = await ciBot();
  const diff = diffFor('src/net/Retry.ts', 'retry(3) // PATH=src/net/Retry.ts');
  const r = await submit(ci.bot, ctx.project.id, diff, [
    { sha: 's1', authorEmail: 'A@x.com', message: 'small', changedLines: 2 },
    { sha: 's2', authorEmail: 'b@x.com', message: 'big', changedLines: 40 },
  ]);
  expect(r.body.kind).toBe('pending');
  const m = (await ctx.admin.get(`/memories/${r.body.memoryId}`)).body.memory;
  expect(m.authorId).toBe(b.id);
  expect(m.source).toEqual({ kind: 'ci', ref: 'h1' });
  expect(a.id).toBeTruthy();
});

test('匹配不到邮箱 → 项目第一个维护者', async () => {
  ctx = await pipelineServer();
  const m = await ctx.human('M', 'maintainer');
  const ci = await ciBot();
  const r = await submit(ci.bot, ctx.project.id, diffFor('src/a.ts', 'x // PATH=src/a.ts'), [{ sha: 's', authorEmail: 'nobody@x.com', message: '', changedLines: 1 }]);
  const mem = (await ctx.admin.get(`/memories/${r.body.memoryId}`)).body.memory;
  expect(mem.authorId).toBe(m.id);
});

test('项目关闭 CI 兜底 → 422；超出每日上限 → 429', async () => {
  ctx = await pipelineServer();
  await ctx.human('M', 'maintainer');
  const ci = await ciBot();
  await ctx.admin.patch('/settings', { ciFallback: { [ctx.project.id]: { enabled: false, dailyLimit: 5 } } });
  expect((await submit(ci.bot, ctx.project.id, DIFF, [])).status).toBe(422);
  await ctx.admin.patch('/settings', { ciFallback: { [ctx.project.id]: { enabled: true, dailyLimit: 1 } } });
  expect((await submit(ci.bot, ctx.project.id, diffFor('src/a.ts', 'a // PATH=src/a.ts'), [])).status).toBe(200);
  expect((await submit(ci.bot, ctx.project.id, diffFor('src/b.ts', 'b // PATH=src/b.ts'), [])).status).toBe(429);
});

test('普通成员的 Agent 提交时填别人的邮箱 → 不冒名，作者是调用方自己', async () => {
  ctx = await pipelineServer();
  const victim = await ctx.human('V', 'maintainer', ['v@x.com']);
  const mallory = await ctx.human('Mal', 'member');
  const r = await submit(mallory.bot, ctx.project.id, diffFor('src/v.ts', 'v // PATH=src/v.ts'), [{ sha: 's', authorEmail: 'v@x.com', message: '', changedLines: 9 }]);
  expect(r.body.kind).toBe('pending');
  const mem = (await ctx.admin.get(`/memories/${r.body.memoryId}`)).body.memory;
  expect(mem.authorId).not.toBe(victim.id);
  expect(mem.authorId).toBe(mallory.agentId);
});
