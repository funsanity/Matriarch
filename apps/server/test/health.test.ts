import { afterEach, expect, test } from 'bun:test';
import { computeHealth, recomputeHealth } from '../src/curator/health';
import { raiseEvent } from '../src/events/service';
import { getMemory, insertMemory } from '../src/memories/store';
import { getSettings, patchSettings } from '../src/settings/store';
import { newMemory } from './helpers';
import { pipelineServer } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());
const sys = { kind: 'system-ai', role: 'reviewer' } as const;
const DAY = 86400_000;

async function setup() {
  ctx = await pipelineServer();
  const db = ctx.s.db;
  const m = insertMemory(db, newMemory(ctx.s, ctx.project.id), sys);
  return { db, m };
}

function addRead(db: any, memberId: string, memoryId: string, at: Date) {
  db.run(
    "insert into read_logs(id, member_id, project_id, session_key, tool, at, kind, memory_ids) values (?, ?, ?, 's', 'claude-code', ?, 'get', ?)",
    [`r-${Math.random()}`, memberId, ctx.project.id, at.toISOString(), JSON.stringify([memoryId])],
  );
}

test('新记忆（无读取）= 0.4×审查分 + 0.3×50 + 0.15×100 + 0.15×100', async () => {
  const { db, m } = await setup();
  const h = computeHealth(db, m, getSettings(db).health, new Date());
  expect(h.parts).toEqual({ review: 90, usage: 50, evidence: 100, freshness: 100 });
  expect(h.score).toBe(81);
});

test('三次"错误"反馈 + 证据失效 → 低于删除阈值 30', async () => {
  const { db, m } = await setup();
  for (let i = 0; i < 3; i++) {
    db.run("insert into feedback(id, memory_id, member_id, value, created_at) values (?, ?, ?, 'wrong', ?)", [`f${i}`, m.id, `u${i}`, new Date().toISOString()]);
  }
  raiseEvent(db, { type: 'evidence-invalid', projectId: m.projectId, memoryId: m.id, payload: { path: 'x' } });
  const h = computeHealth(db, getMemory(db, m.id)!, getSettings(db).health, new Date());
  expect(h.parts.evidence).toBe(0);
  expect(h.parts.usage).toBe(0);
  expect(h.score).toBeLessThan(30);
});

test('版本不符 → 证据分 50；读取随时间衰减：60 天前的读取贡献约为今天的 1/4', async () => {
  const { db, m } = await setup();
  const now = new Date();
  raiseEvent(db, { type: 'version-mismatch', projectId: m.projectId, memoryId: m.id, payload: {} });
  expect(computeHealth(db, m, getSettings(db).health, now).parts.evidence).toBe(50);
  const base = computeHealth(db, m, getSettings(db).health, now).parts.usage;
  addRead(db, 'u1', m.id, now);
  const today = computeHealth(db, m, getSettings(db).health, now).parts.usage - base;
  db.run('delete from read_logs');
  addRead(db, 'u1', m.id, new Date(now.getTime() - 60 * DAY));
  const old = computeHealth(db, m, getSettings(db).health, now).parts.usage - base;
  expect(today).toBeGreaterThan(0);
  // log2(1+1)=1 → 20；log2(1+0.25)≈0.32 → 6.4
  expect(Math.round(today)).toBe(20);
  expect(Math.round(old)).toBe(6);
});

test('长期未更新未读取 → 新鲜度线性降到 0；权重可改为只看证据', async () => {
  const { db, m } = await setup();
  const s = getSettings(db).health;
  expect(computeHealth(db, m, s, new Date(Date.now() + 105 * DAY)).parts.freshness).toBe(50);
  expect(computeHealth(db, m, s, new Date(Date.now() + 200 * DAY)).parts.freshness).toBe(0);
  patchSettings(db, { health: { weights: { review: 0, usage: 0, evidence: 1, freshness: 0 } } });
  raiseEvent(db, { type: 'evidence-invalid', projectId: m.projectId, memoryId: m.id, payload: {} });
  expect(computeHealth(db, m, getSettings(db).health, new Date()).score).toBe(0);
});

test('整理 AI 的评价优先于入库审查分', async () => {
  const { db, m } = await setup();
  db.run('update memories set curator_verdict = ? where id = ?', [JSON.stringify({ health: 40 }), m.id]);
  expect(computeHealth(db, m, getSettings(db).health, new Date()).parts.review).toBe(40);
});

test('recomputeHealth 写回列；GET /memories?healthBelow=60 只返回低分，sort=health 升序', async () => {
  const { db, m } = await setup();
  const low = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '低分' }), sys);
  raiseEvent(db, { type: 'evidence-invalid', projectId: low.projectId, memoryId: low.id, payload: {} });
  for (let i = 0; i < 3; i++) {
    db.run("insert into feedback(id, memory_id, member_id, value, created_at) values (?, ?, ?, 'wrong', ?)", [`f${i}`, low.id, `u${i}`, new Date().toISOString()]);
  }
  expect(recomputeHealth(db)).toBe(2);
  expect(getMemory(db, m.id)!.health).toBe(81);
  expect(getMemory(db, m.id)!.healthParts).toEqual({ review: 90, usage: 50, evidence: 100, freshness: 100 });
  const r = await ctx.admin.get(`/memories?project=${ctx.project.id}&healthBelow=60`);
  expect(r.body.memories.map((x: any) => x.id)).toEqual([low.id]);
  const sorted = await ctx.admin.get(`/memories?project=${ctx.project.id}&sort=health`);
  expect(sorted.body.memories.map((x: any) => x.id)).toEqual([low.id, m.id]);
});
