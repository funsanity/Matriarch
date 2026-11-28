import { afterEach, expect, test } from 'bun:test';
import { formatRunSummary } from '@matriarch/shared/review-summary';
import { getTypeByName } from '../src/catalog/types';
import { recomputeHealth } from '../src/curator/health';
import { getRun } from '../src/curator/runs';
import { estimateRun, selectScheduled, tickScheduler } from '../src/curator/scheduler';
import { drainTriggers, enqueueTrigger } from '../src/curator/triggers';
import { raiseEvent } from '../src/events/service';
import { getMemory, insertMemory } from '../src/memories/store';
import type { ModelRequest } from '../src/models/types';
import { getSettings, patchSettings, setAiPaused } from '../src/settings/store';
import { installCurator as install } from './curator-helpers';
import { newMemory } from './helpers';
import { pipelineServer } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());
const sys = { kind: 'system-ai', role: 'reviewer' } as const;
const DAY = 86400_000;

const installCurator = (respond?: (ids: string[], req: ModelRequest) => unknown) => install(ctx.s, respond);

function wrong(db: any, id: string, n = 3) {
  for (let i = 0; i < n; i++) db.run("insert into feedback(id, memory_id, member_id, value, created_at) values (?, ?, ?, 'wrong', ?)", [`f-${id}-${i}`, id, `u${i}`, new Date().toISOString()]);
}

async function setup(n = 7) {
  ctx = await pipelineServer();
  const db = ctx.s.db;
  const ms = [];
  for (let i = 0; i < n; i++) ms.push(insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: `记忆 ${i}` }), sys));
  return { db, ms };
}

test('手动按健康分 < 60 圈定：预计调用次数；运行后汇总含净减少；普通成员 403', async () => {
  const { db, ms } = await setup(9);
  for (const m of ms.slice(0, 7)) wrong(db, m.id);
  recomputeHealth(db);
  expect(estimateRun(db, { projectId: ctx.project.id, healthBelow: 60 })).toEqual({ count: 7, modelCalls: 2 });
  const est = await ctx.admin.get(`/reviews/estimate?project=${ctx.project.id}&healthBelow=60`);
  expect(est.body).toEqual({ count: 7, modelCalls: 2 });
  installCurator((ids) => ({
    assessments: ids.map((id) => ({ id, health: 20, purpose: '', stillValid: false, notes: '' })),
    suggestions: [{ kind: 'delete', ids: [ids[0]], reason: '错误' }],
  }));
  patchSettings(db, { executionMode: 'direct' });
  const u = await ctx.human('U', 'member');
  expect((await u.client.post('/reviews', { scope: { projectId: ctx.project.id, healthBelow: 60 } })).status).toBe(403);
  const r = await ctx.admin.post('/reviews?wait=1', { scope: { projectId: ctx.project.id, healthBelow: 60 } });
  expect(r.status).toBe(200);
  expect(r.body.run).toMatchObject({ kind: 'manual', status: 'done', estimate: 2 });
  expect(r.body.run.summary).toMatchObject({ reviewed: 7, applied: 2, netReduction: 2, modelCalls: 2 });
  expect(formatRunSummary(r.body.run.summary)).toContain('净减少 2 条');
  const got = await ctx.admin.get(`/reviews/${r.body.run.id}`);
  expect(got.body.proposals).toHaveLength(2);
  expect((await ctx.admin.get(`/reviews?project=${ctx.project.id}`)).body.runs.map((x: any) => x.id)).toContain(r.body.run.id);
});

test('定时：未开启不跑；开启后到点当天只跑一次，额度 3 → 只审 3 条', async () => {
  const { db } = await setup(7);
  const cur = installCurator();
  const at3 = new Date(2026, 10, 30, 3, 30);
  expect(await tickScheduler(ctx.s.deps, at3)).toBeNull();
  patchSettings(db, { reviewSchedule: { enabled: true, dailyQuota: 3 } });
  expect(await tickScheduler(ctx.s.deps, new Date(2026, 10, 30, 2, 59))).toBeNull();
  const run = await tickScheduler(ctx.s.deps, at3);
  expect(run).toMatchObject({ kind: 'scheduled', status: 'done' });
  expect(run!.summary.reviewed).toBe(3);
  expect(await tickScheduler(ctx.s.deps, new Date(2026, 10, 30, 9, 0))).toBeNull();
  expect(cur.requests).toHaveLength(1);
  const next = await tickScheduler(ctx.s.deps, new Date(2026, 11, 1, 3, 5));
  expect(next!.summary.reviewed).toBe(3);
});

test('定时只挑有变化 / 低分 / 有反馈 / 长期未用的；团队标准排最后', async () => {
  const { db, ms } = await setup(4);
  const now = new Date();
  const later = new Date(now.getTime() + 10 * DAY);
  for (const m of ms) db.run('update memories set reviewed_at = ? where id = ?', [new Date(now.getTime() + 1000).toISOString(), m.id]);
  const s = getSettings(db);
  expect(selectScheduled(db, s, later)).toEqual([]);
  wrong(db, ms[0]!.id, 1);
  db.run("update feedback set created_at = ? where memory_id = ?", [new Date(now.getTime() + 2 * DAY).toISOString(), ms[0]!.id]);
  db.run('update memories set updated_at = ? where id = ?', [new Date(now.getTime() + 3 * DAY).toISOString(), ms[1]!.id]);
  db.run('update memories set health = 40 where id = ?', [ms[2]!.id]);
  const std = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '标准', typeId: getTypeByName(db, '团队标准')!.id }), sys);
  const picked = selectScheduled(db, s, later);
  expect(new Set(picked.slice(0, 3))).toEqual(new Set([ms[0]!.id, ms[1]!.id, ms[2]!.id]));
  expect(picked[3]).toBe(std.id);
  expect(picked).not.toContain(ms[3]!.id);
  expect(selectScheduled(db, s, new Date(now.getTime() + 200 * DAY))).toContain(ms[3]!.id); // 长期未用
});

test('"错误"反馈 → 产生一个触发型复审，drain 后该记忆有 reviewed_at', async () => {
  const { db, ms } = await setup(1);
  const u = await ctx.human('U', 'member');
  installCurator();
  expect((await u.bot.post(`/memories/${ms[0]!.id}/feedback`, { value: 'wrong', reason: '按它改了还是报错' })).status).toBe(200);
  const q = db.query("select * from review_runs where kind = 'trigger'").all() as any[];
  expect(q).toHaveLength(1);
  expect(q[0].status).toBe('queued');
  expect(JSON.parse(q[0].scope).reason).toContain('错误');
  expect(await drainTriggers(ctx.s.deps)).toBe(1);
  expect(getRun(db, q[0].id)!.status).toBe('done');
  expect(getMemory(db, ms[0]!.id)!.reviewedAt).toBeTruthy();
});

test('同一记忆同时收到错误反馈、证据失效、版本不符 → 只排一个，原因合并', async () => {
  const { db, ms } = await setup(1);
  const id = ms[0]!.id;
  const u = await ctx.human('U', 'member');
  await u.bot.post(`/memories/${id}/feedback`, { value: 'wrong' });
  raiseEvent(db, { type: 'evidence-invalid', projectId: ctx.project.id, memoryId: id, payload: { missing: ['a.ts'] } });
  raiseEvent(db, { type: 'version-mismatch', projectId: ctx.project.id, memoryId: id, payload: { pkg: 'cocos-creator', from: '3.7.2', to: '3.8.0', range: '3.7.x' } });
  expect(enqueueTrigger(db, id, '再来一次')).toBeNull();
  const q = db.query("select * from review_runs where kind = 'trigger'").all() as any[];
  expect(q).toHaveLength(1);
  const reason = JSON.parse(q[0].scope).reason as string;
  expect(reason).toContain('证据失效');
  expect(reason).toContain('cocos-creator 3.7.2 → 3.8.0');
  const cur = installCurator();
  await drainTriggers(ctx.s.deps);
  expect(cur.requests).toHaveLength(1);
  expect(cur.requests[0]!.user).toContain('cocos-creator 3.7.2 → 3.8.0');
});

test('依赖升级上报的版本不符事件 → 触发复审，提示里含包名、from/to 与适用范围', async () => {
  const { db, ms } = await setup(1);
  const u = await ctx.human('U', 'member');
  const payload = { pkg: 'cocos-creator', from: '3.7.2', to: '3.8.0', range: '3.7.x', reason: 'upgrade' };
  expect((await u.bot.post('/events', { type: 'version-mismatch', memoryId: ms[0]!.id, payload })).status).toBe(200);
  const ev = db.query("select payload from events where type = 'version-mismatch'").get() as any;
  expect(JSON.parse(ev.payload)).toMatchObject(payload);
  const cur = installCurator();
  expect(await drainTriggers(ctx.s.deps)).toBe(1);
  const user = cur.requests[0]!.user;
  expect(user).toContain('依赖升级');
  expect(user).toContain('cocos-creator 3.7.2 → 3.8.0');
  expect(user).toContain('3.7.x');
});

test('AI 暂停时触发保持 queued，恢复后 drain 处理', async () => {
  const { db, ms } = await setup(1);
  installCurator();
  enqueueTrigger(db, ms[0]!.id, '测试');
  const human = { kind: 'human', memberId: 'x' } as const;
  setAiPaused(db, true, human);
  expect(await drainTriggers(ctx.s.deps)).toBe(0);
  expect((db.query("select status from review_runs where kind = 'trigger'").get() as any).status).toBe('queued');
  setAiPaused(db, false, human);
  expect(await drainTriggers(ctx.s.deps)).toBe(1);
});
