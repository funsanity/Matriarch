import { afterEach, expect, test } from 'bun:test';
import { updateType } from '../src/catalog/types';
import { resumeQueue } from '../src/pipeline/queue';
import { DIFF, genOutput, pipelineServer, SESSION_SECRET } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());

async function draftAs(client: any, projectId: string) {
  const r = await client.post('/drafts', { projectId, source: { kind: 'web', ref: '' }, tool: null, diff: DIFF, session: SESSION_SECRET });
  expect(r.status).toBe(200);
  return r.body.draft;
}

test('共享时验证结果为"未验证" → 422 VERIFICATION_REQUIRED', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const d = await draftAs(a.client, ctx.project.id);
  const r = await a.client.post(`/drafts/${d.id}/share`, { edits: { body: { ...d.candidate.body, verification: '未验证' } } });
  expect(r.status).toBe(422);
  expect(r.body.code).toBe('VERIFICATION_REQUIRED');
});

test('审查 solved=false 即使 95 分也退回；84 分退回；85 分且已解决已验证 → 待审核', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  ctx.models.setReview({ score: 95, solved: false });
  expect((await ctx.capture(a.bot)).body.kind).toBe('returned');
  ctx.models.setReview({ score: 84, solved: true, verified: true });
  expect((await ctx.capture(a.bot)).body.kind).toBe('returned');
  ctx.models.setReview({ score: 85 });
  const ok = await ctx.capture(a.bot);
  expect(ok.body.kind).toBe('pending');
  const m = (await ctx.admin.get(`/memories/${ok.body.memoryId}`)).body.memory;
  expect(m.status).toBe('pending');
  expect(m.review.score).toBe(85);
  const ev = ctx.s.db.query("select * from events where type = 'pending-approval' and memory_id = ?").get(ok.body.memoryId);
  expect(ev).toBeTruthy();
});

test('退回后服务端不保留草稿；作者收到含完整候选的通知', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const d = await draftAs(a.client, ctx.project.id);
  ctx.models.setReview({ score: 40, comments: '不可复用' });
  const r = await a.client.post(`/drafts/${d.id}/share`, {});
  expect(r.body).toEqual({ kind: 'returned', score: 40, comments: '不可复用' });
  expect(ctx.s.db.query('select 1 from drafts where id = ?').get(d.id)).toBeNull();
  const n = ctx.s.db.query("select * from notifications where member_id = ? and kind = 'returned-to-author'").get(a.id) as any;
  expect(JSON.parse(n.payload).candidate.title).toBe(d.candidate.title);
});

test('类型策略 auto → 直接生效且 approvedBy=system:type-policy', async () => {
  ctx = await pipelineServer();
  updateType(ctx.s.db, ctx.typeId('项目知识'), { approval: 'auto' });
  const a = await ctx.human('A', 'member');
  const r = await ctx.capture(a.bot);
  expect(r.body.kind).toBe('active');
  const m = (await ctx.admin.get(`/memories/${r.body.memoryId}`)).body.memory;
  expect(m.status).toBe('active');
  expect(m.approvedBy).toBe('system:type-policy');
});

test('作者指定 auto 类型，但审查认定团队标准 → 待审核且需要人类批准', async () => {
  ctx = await pipelineServer();
  updateType(ctx.s.db, ctx.typeId('项目知识'), { approval: 'auto' });
  ctx.models.setReview({ type: '团队标准', score: 90 });
  const a = await ctx.human('A', 'member');
  const m = await ctx.human('M', 'maintainer');
  const r = await ctx.capture(a.bot);
  expect(r.body.kind).toBe('pending');
  const mem = (await ctx.admin.get(`/memories/${r.body.memoryId}`)).body.memory;
  expect(mem.typeId).toBe(ctx.typeId('团队标准'));
  expect((await m.bot.post(`/memories/${r.body.memoryId}/approve`)).status).toBe(403);
  expect((await m.client.post(`/memories/${r.body.memoryId}/approve`)).status).toBe(200);
});

test('审查请求只含候选、diff、相似记忆与验证结果，不含会话原文和生成提示', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  await ctx.capture(a.bot);
  const req = ctx.models.rev.requests.at(-1)!;
  expect(req.user).not.toContain(SESSION_SECRET);
  expect(req.user).toContain('bar.addComponent(SafeArea)');
  expect(req.user).toContain('iPhone 14 真机通过');
  expect(req.system).not.toContain('生成 AI');
  expect(ctx.models.gen.requests.at(-1)!.user).toContain(SESSION_SECRET);
});

test('Agent /capture：不值得记 → not-worth；访客 → 403', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  ctx.models.setGen({ worth: false, reasonIfNot: '未解决' });
  expect((await ctx.capture(a.bot)).body).toEqual({ kind: 'not-worth', reason: '未解决' });
  const v = await ctx.human('V', 'visitor');
  expect((await ctx.capture(v.bot)).status).toBe(403);
});

test('AI 暂停时 /capture 入队；恢复后自动处理队列', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  await ctx.admin.post('/ai/pause');
  const r = await ctx.capture(a.bot);
  expect(r.status).toBe(200);
  expect(r.body.kind).toBe('queued');
  expect((ctx.s.db.query("select count(*) n from capture_queue where status = 'queued'").get() as any).n).toBe(1);
  await ctx.admin.post('/ai/unpause');
  for (let i = 0; i < 50 && (ctx.s.db.query('select count(*) n from capture_queue').get() as any).n > 0; i++) await Bun.sleep(20);
  expect((ctx.s.db.query('select count(*) n from capture_queue').get() as any).n).toBe(0);
  expect((ctx.s.db.query("select count(*) n from memories where status = 'pending'").get() as any).n).toBe(1);
});

test('AI 每日额度用尽时排队的捕获，在次日每小时任务里自动处理', async () => {
  ctx = await pipelineServer();
  await ctx.admin.patch('/settings', { aiLimits: { perDay: 1 } });
  const a = await ctx.human('A', 'member');
  expect((await ctx.capture(a.bot)).body.kind).not.toBe('queued');
  const r = await ctx.capture(a.bot);
  expect(r.body.kind).toBe('queued');
  const queued = () => (ctx.s.db.query('select count(*) n from capture_queue').get() as any).n;
  const genCalls = ctx.models.gen.requests.length;
  // 当天额度仍用尽：不处理，也不调用模型
  expect(await resumeQueue(ctx.s.deps)).toBe(0);
  expect(queued()).toBe(1);
  expect(ctx.models.gen.requests.length).toBe(genCalls);
  ctx.s.advance(24 * 3600_000);
  expect(await resumeQueue(ctx.s.deps)).toBe(1);
  expect(queued()).toBe(0);
  expect(ctx.models.gen.requests.length).toBe(genCalls + 1);
});

test('每日创建上限：超限 → 429 QUOTA_EXCEEDED；/capture/quota 返回已用与上限', async () => {
  ctx = await pipelineServer();
  await ctx.admin.patch('/settings', { captureDailyLimit: 2 });
  const a = await ctx.human('A', 'member');
  ctx.models.setGen({ worth: false, reasonIfNot: 'x' });
  await ctx.capture(a.bot);
  await ctx.capture(a.bot);
  await a.client.post('/drafts', { projectId: ctx.project.id, source: { kind: 'web', ref: '' }, tool: null, diff: DIFF });
  const over = await ctx.capture(a.bot);
  expect(over.status).toBe(429);
  expect(over.body.code).toBe('QUOTA_EXCEEDED');
  expect((await a.bot.get(`/capture/quota?project=${ctx.project.id}`)).body).toEqual({ used: 2, limit: 2 });
  expect((await a.client.get(`/capture/quota?project=${ctx.project.id}`)).body).toEqual({ used: 1, limit: 2 });
});

test('共享时可选追加到相似记忆的问题线', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const first = await ctx.capture(a.bot);
  await ctx.admin.post(`/memories/${first.body.memoryId}/approve`);
  const d = await draftAs(a.client, ctx.project.id);
  expect(d.similar[0].id).toBe(first.body.memoryId);
  const r = await a.client.post(`/drafts/${d.id}/share`, { appendTo: first.body.memoryId });
  const second = (await ctx.admin.get(`/memories/${r.body.memoryId}`)).body;
  expect(second.memory.threadId).toBeTruthy();
  expect(second.thread.map((t: any) => t.id)).toEqual([first.body.memoryId, r.body.memoryId]);
});

test('丢弃草稿；他人不能共享我的草稿', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const b = await ctx.human('B', 'member');
  const d = await draftAs(a.client, ctx.project.id);
  expect((await b.client.post(`/drafts/${d.id}/share`, {})).status).toBe(404);
  expect((await a.client.post(`/drafts/${d.id}/discard`)).status).toBe(200);
  expect((await a.client.post(`/drafts/${d.id}/share`, {})).status).toBe(404);
  expect(genOutput().worth).toBe(true);
});

test('验证结果缺失：网页/命令行草稿仍返回候选（供预览补充或存为个人记忆）；Agent /capture → not-worth NOT_VERIFIED', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  ctx.models.setGen(genOutput({ verification: '未验证' }));
  const d = await draftAs(a.client, ctx.project.id);
  expect(d.worth).toBe(true);
  expect(d.candidate.body.verification).toBe('未验证');
  expect((await a.client.post(`/drafts/${d.id}/share`, {})).body.code).toBe('VERIFICATION_REQUIRED');
  const fixed = await a.client.post(`/drafts/${d.id}/share`, { edits: { body: { ...d.candidate.body, verification: 'iPhone 14 真机通过' } } });
  expect(fixed.body.kind).toBe('pending');
  expect((await ctx.capture(a.bot)).body).toEqual({ kind: 'not-worth', reason: 'NOT_VERIFIED' });
});

test('服务端草稿不保存会话原文；不值得记录的草稿不保存；过期草稿被定时清理', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const d = await draftAs(a.client, ctx.project.id);
  const rows = () => ctx.s.db.query('select id, payload from drafts').all() as { id: string; payload: string }[];
  expect(rows().map((r) => r.id)).toEqual([d.id]);
  expect(rows()[0]!.payload).not.toContain(SESSION_SECRET);
  ctx.models.setGen({ worth: false, reasonIfNot: '未解决' });
  expect((await draftAs(a.client, ctx.project.id)).worth).toBe(false);
  expect(rows()).toHaveLength(1);
  const { purgeExpiredDrafts } = await import('../src/pipeline/generate');
  purgeExpiredDrafts(ctx.s.db, new Date(Date.now() + 25 * 3600_000));
  expect(rows()).toHaveLength(0);
});

test('生成阶段模型输出异常 → 产生 pipeline-failed 事件（stage=generate）', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  ctx.models.setGen('不是 JSON 对象');
  const r = await a.client.post('/drafts', { projectId: ctx.project.id, source: { kind: 'web', ref: '' }, tool: null, diff: DIFF });
  expect(r.status).toBeGreaterThanOrEqual(500);
  const ev = ctx.s.db.query("select payload from events where type = 'pipeline-failed'").all() as { payload: string }[];
  expect(ev.map((e) => JSON.parse(e.payload).stage)).toEqual(['generate']);
});

test('审查说明：报错特征来自运行输出、diff 里通常看不到，不能因此扣分；审查请求单列报错特征并注明来源', async () => {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  ctx.models.setGen({ ...genOutput(), triggers: { errorSignatures: ['E_ROUNDING: total mismatch'], keywords: ['toFixed'] } });
  await ctx.capture(a.bot, { errorText: 'error: E_ROUNDING: total mismatch, expected 1.01 got 1.00' });
  const req = ctx.models.rev.requests.at(-1)!;
  expect(req.system).toContain('报错特征来自运行时输出');
  expect(req.user).toContain('## 报错特征（来自运行输出，diff 中通常看不到）');
  expect(req.user).toContain('E_ROUNDING: total mismatch');
});
