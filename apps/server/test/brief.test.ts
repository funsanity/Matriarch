import { afterEach, expect, test } from 'bun:test';
import { buildBrief, isoWeek, publishBrief, tickBrief } from '../src/curator/brief';
import { applyProposal } from '../src/curator/apply';
import { createProposal } from '../src/curator/proposals';
import { insertMemory } from '../src/memories/store';
import { FakeAdapter } from '../src/models/fake';
import type { ModelRequest } from '../src/models/types';
import { patchSettings, setAiRolePaused } from '../src/settings/store';
import { newMemory } from './helpers';
import { pipelineServer } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());
const sys = { kind: 'system-ai', role: 'reviewer' } as const;

// 2026-11-30 是周一；上周 = 2026-11-23（周一）00:00 起 7 天 = ISO 2026-W48
const MON = (h: number, m = 0) => new Date(2026, 10, 30, h, m);
const LAST_WEEK = new Date(2026, 10, 23);
const IN_WEEK = new Date(2026, 10, 25, 10, 0);

function noCurator() {
  const prev = ctx.s.deps.models!;
  ctx.s.deps.models = { has: (r) => r !== 'curator' && prev.has(r), get: (r) => prev.get(r) };
}

function installBriefModel(respond: (req: ModelRequest) => string) {
  const cur = new FakeAdapter([respond]);
  const prev = ctx.s.deps.models!;
  ctx.s.deps.models = { has: () => true, get: (r) => (r === 'curator' ? cur : prev.get(r)) };
  return cur;
}

/** 上周：1 次避坑、1 次漏召回、整理建议合并 2 → 1（净减少 1）、1 张待处理抽查。 */
async function weekData() {
  const db = ctx.s.db;
  const m = await ctx.human('M', 'maintainer');
  const before = new Date(2026, 10, 10);
  const a = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '超时重试 A' }), sys, before);
  const b = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '超时重试 B' }), sys, before);
  const verdict = { failThenFix: null, avoided: [a.id], missed: [{ memoryId: b.id, at: IN_WEEK.toISOString(), errorText: 'x' }] };
  db.run("insert into session_reports(id, member_id, project_id, session_key, tool, verdict, created_at) values ('r1', ?, ?, 's1', 'claude-code', ?, ?)", [
    m.id, ctx.project.id, JSON.stringify(verdict), IN_WEEK.toISOString(),
  ]);
  const p = createProposal(db, {
    runId: null, projectId: ctx.project.id, kind: 'merge', memoryIds: [a.id, b.id], content: null, reason: '重复',
    mustConfirm: false, mustReason: null, baseVersions: { [a.id]: 1, [b.id]: 1 },
  }, IN_WEEK);
  applyProposal(db, p, { kind: 'human', memberId: m.id }, IN_WEEK);
  db.run("insert into spot_checks(id, audit_id, role, action, created_at) values ('sc1', 'au1', 'curator', 'merge', ?)", [IN_WEEK.toISOString()]);
  return { m, a, b };
}

test('isoWeek：2026-11-23 → 2026-W48；2027-01-01 → 2026-W53', () => {
  expect(isoWeek(LAST_WEEK)).toBe('2026-W48');
  expect(isoWeek(new Date(2027, 0, 1))).toBe('2026-W53');
  expect(isoWeek(new Date(2026, 0, 1))).toBe('2026-W01');
});

test('周一 09:00 后生成上周简报并通知管理员与维护者，普通成员收不到；接口权限', async () => {
  ctx = await pipelineServer();
  noCurator();
  const { m } = await weekData();
  const u = await ctx.human('U', 'member');
  expect(await tickBrief(ctx.s.deps, MON(8, 59))).toBeNull();
  const brief = await tickBrief(ctx.s.deps, MON(9, 30));
  expect(brief).toMatchObject({ week: '2026-W48' });
  expect(brief!.stats).toMatchObject({ avoided: 1, missed: 1, netReduction: 1, curatorReduction: 1, pendingSpotChecks: 1 });
  const notified = (ctx.s.db.query("select member_id from notifications where kind = 'weekly-brief'").all() as any[]).map((r) => r.member_id);
  const adminId = (ctx.s.db.query("select id from members where name = 'admin'").get() as any).id;
  expect(new Set(notified)).toEqual(new Set([adminId, m.id, m.agentId]));
  expect(notified).not.toContain(u.id);
  const payload = JSON.parse((ctx.s.db.query("select payload from notifications where kind = 'weekly-brief'").get() as any).payload);
  expect(payload).toMatchObject({ briefId: brief!.id, week: '2026-W48' });
  expect(typeof payload.summary).toBe('string');
  expect(payload.summary.length).toBeGreaterThan(0);
  expect(payload.summary.length).toBeLessThanOrEqual(121);
  // M1：通知只带统计数字，不带记忆标题（收件的维护者未必能读所有项目）
  expect(payload.summary).toContain('避坑 1 次');
  expect(payload.summary).toContain('净减少 1 条');
  expect(JSON.stringify(payload)).not.toContain('超时重试');

  const list = await m.client.get('/briefs');
  expect(list.status).toBe(200);
  expect(list.body.briefs.map((x: any) => x.week)).toEqual(['2026-W48']);
  expect((await m.client.get(`/briefs/${brief!.id}`)).body.brief.text).toBe(brief!.text);
  expect((await u.client.get('/briefs')).status).toBe(403);
  expect((await u.client.get(`/briefs/${brief!.id}`)).status).toBe(403);
  expect((await m.client.post('/briefs/run')).status).toBe(403);
  const run = await ctx.admin.post('/briefs/run');
  expect(run.status).toBe(200);
  expect(run.body.brief.week).toMatch(/^\d{4}-W\d{2}$/);
});

test('同一周只生成一次', async () => {
  ctx = await pipelineServer();
  noCurator();
  await ctx.human('M', 'maintainer');
  expect(await tickBrief(ctx.s.deps, MON(9, 0))).not.toBeNull();
  expect(await tickBrief(ctx.s.deps, MON(10, 0))).toBeNull();
  expect(await tickBrief(ctx.s.deps, new Date(2026, 11, 1, 9, 0))).toBeNull();
  expect((ctx.s.db.query('select count(*) n from briefs').get() as any).n).toBe(1);
  expect((ctx.s.db.query("select count(*) n from notifications where kind = 'weekly-brief'").get() as any).n).toBe(3); // 管理员、维护者及其 Agent
  // 下一周一再生成 W49
  expect((await tickBrief(ctx.s.deps, new Date(2026, 11, 7, 9, 5)))!.week).toBe('2026-W49');
});

test('curator 未配置 → 模板正文仍含避坑数与净减少；被暂停的 AI 列出', async () => {
  ctx = await pipelineServer();
  noCurator();
  await weekData();
  setAiRolePaused(ctx.s.db, 'curator', true, { kind: 'system-ai', role: 'curator' });
  const brief = await buildBrief(ctx.s.deps, LAST_WEEK);
  expect(brief.week).toBe('2026-W48');
  expect(brief.text).toContain('避坑 1 次');
  expect(brief.text).toContain('净减少 1 条');
  expect(brief.text).toContain('超时重试 A');
  expect(brief.stats.pausedRoles).toEqual(['curator']);
  expect(brief.text).toContain('被暂停的 AI：整理 AI');
});

test('整理 AI 可用 → 正文来自模型（≤ 600 字），提示里带统计；模型失败 → 模板', async () => {
  ctx = await pipelineServer();
  await weekData();
  const cur = installBriefModel(() => JSON.stringify({ text: `上周避坑 1 次，整理很顺利。${'好'.repeat(800)}` }));
  const brief = await buildBrief(ctx.s.deps, LAST_WEEK);
  expect(brief.text.startsWith('上周避坑 1 次')).toBe(true);
  expect([...brief.text].length).toBeLessThanOrEqual(600);
  expect(cur.requests[0]!.user).toContain('"avoided": 1');
  installBriefModel(() => 'not json');
  const again = await buildBrief(ctx.s.deps, LAST_WEEK);
  expect(again.id).toBe(brief.id);
  expect(again.text).toContain('避坑 1 次');
  expect(again.text).toContain('净减少 1 条');
});

test('M1 非管理员读简报：最有用里看不到无权读的项目的记忆；有过滤时正文换成按过滤后统计的模板', async () => {
  ctx = await pipelineServer();
  const { m } = await weekData();
  const db = ctx.s.db;
  const p2 = (await ctx.admin.post('/projects', { code: 'secret', name: '机密' })).body.project;
  const hidden = insertMemory(db, newMemory(ctx.s, p2.id, { title: '机密项目的坑' }), sys, new Date(2026, 10, 10));
  const verdict = { failThenFix: null, avoided: [hidden.id], missed: [] };
  db.run("insert into session_reports(id, member_id, project_id, session_key, tool, verdict, created_at) values ('r2', ?, ?, 's2', 'claude-code', ?, ?)", [
    m.id, p2.id, JSON.stringify(verdict), IN_WEEK.toISOString(),
  ]);
  installBriefModel(() => JSON.stringify({ text: '上周最有用：《机密项目的坑》、《超时重试 A》。' }));
  const brief = await publishBrief(ctx.s.deps, LAST_WEEK);
  expect(brief.stats.topUseful.map((t: any) => t.title)).toContain('机密项目的坑');
  // 通知里不带标题（AI 正文里的也不行）
  const payloads = (db.query("select payload from notifications where kind = 'weekly-brief'").all() as any[]).map((r) => r.payload);
  expect(payloads.length).toBeGreaterThan(0);
  for (const pl of payloads) expect(pl).not.toContain('机密项目的坑');

  const one = (await m.client.get(`/briefs/${brief.id}`)).body.brief;
  expect(one.stats.topUseful.map((t: any) => t.title)).toEqual(['超时重试 A']);
  expect(one.text).not.toContain('机密项目的坑');
  expect(one.text).toContain('超时重试 A');
  expect(one.text).toContain('避坑 2 次');
  const list = (await m.client.get('/briefs')).body.briefs[0];
  expect(list.text).not.toContain('机密项目的坑');
  expect(list.stats.topUseful.map((t: any) => t.title)).toEqual(['超时重试 A']);
  // 管理员看到原文
  expect((await ctx.admin.get(`/briefs/${brief.id}`)).body.brief.text).toBe(brief.text);
});

test('错过周一 09:00（服务停机）→ 之后第一次到点检查时补生成上周简报', async () => {
  ctx = await pipelineServer();
  noCurator();
  expect((await tickBrief(ctx.s.deps, new Date(2026, 11, 2, 14, 0)))!.week).toBe('2026-W48');
});

test('brief.enabled=false 不生成', async () => {
  ctx = await pipelineServer();
  noCurator();
  patchSettings(ctx.s.db, { brief: { enabled: false } });
  expect(await tickBrief(ctx.s.deps, MON(9, 30))).toBeNull();
  expect((ctx.s.db.query('select count(*) n from briefs').get() as any).n).toBe(0);
});
