import { afterEach, expect, test } from 'bun:test';
import { updateType } from '../src/catalog/types';
import { CURATOR } from '../src/curator/review';
import { deleteMemory, mergeMemories } from '../src/memories/ops';
import { getMemory, insertMemory } from '../src/memories/store';
import { getSettings, patchSettings } from '../src/settings/store';
import { newMemory } from './helpers';
import { diffFor, genOutput, pipelineServer } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());
const sys = { kind: 'system-ai', role: 'reviewer' } as const;

async function setup(random = 0.99) {
  ctx = await pipelineServer();
  ctx.s.deps.random = () => random;
  const a = await ctx.human('A', 'member');
  const m = await ctx.human('M', 'maintainer');
  return { db: ctx.s.db, a, m };
}
const pending = (db: any) => db.query("select * from spot_checks where status = 'pending' order by created_at").all() as any[];

test('random 恒为 0.99 时只有必抽进入：审查 86 分（门槛 85）被抽，95 分不被抽', async () => {
  const { db, a } = await setup(0.99);
  ctx.models.setReview({ score: 95 });
  expect((await ctx.capture(a.bot)).body.kind).toBe('pending');
  expect(pending(db)).toHaveLength(0);
  ctx.models.setReview({ score: 86 });
  ctx.models.setGen(genOutput({ title: '金额四舍五入误差', path: 'src/other.ts' }));
  const r = await ctx.capture(a.bot, { diff: diffFor('src/other.ts', 'const fixed = 2;') });
  expect(r.body.kind).toBe('pending');
  const sc = pending(db);
  expect(sc).toHaveLength(1);
  expect(sc[0].action).toBe('review-pass');
  expect(sc[0].role).toBe('reviewer');
  expect(sc[0].must).toContain('门槛');
});

test('random 恒为 0 时 AI 删除被抽（比例 0.5）；人类删除不抽', async () => {
  const { db, m } = await setup(0);
  const x = insertMemory(db, newMemory(ctx.s, ctx.project.id), sys);
  const y = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '另一条' }), sys);
  deleteMemory(db, { kind: 'human', memberId: m.id }, y.id);
  expect(pending(db)).toHaveLength(0);
  deleteMemory(db, CURATOR, x.id);
  const sc = pending(db);
  expect(sc).toHaveLength(1);
  expect(sc[0]).toMatchObject({ action: 'delete', role: 'curator', must: null });
});

test('热门记忆被合并 → 必抽', async () => {
  const { db } = await setup(0.99);
  const to = insertMemory(db, newMemory(ctx.s, ctx.project.id), sys);
  const from = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '热门' }), sys);
  for (const n of ['L1', 'L2', 'L3']) await (await ctx.human(n, 'member')).client.post(`/memories/${from.id}/like`);
  mergeMemories(db, CURATOR, to.id, [from.id]);
  const sc = pending(db);
  expect(sc).toHaveLength(1);
  expect(sc[0].must).toContain('热门');
  expect(JSON.parse(sc[0].memory_ids)).toEqual(expect.arrayContaining([to.id, from.id]));
});

test('推翻一次 AI 删除 → 记忆从回收站恢复、作者收到 overturned；Agent 推翻 → 403；列表带记忆标题', async () => {
  const { db, m, a } = await setup(0);
  const x = insertMemory(db, newMemory(ctx.s, ctx.project.id, { authorId: a.id, title: '被误删的经验' }), sys);
  deleteMemory(db, CURATOR, x.id);
  const list = await m.client.get('/spot-checks?status=pending');
  expect(list.status).toBe(200);
  const card = list.body.spotChecks[0];
  expect(card.memories[0].title).toBe('被误删的经验');
  expect((await m.bot.post(`/spot-checks/${card.id}/overturn`)).status).toBe(403);
  const r = await m.client.post(`/spot-checks/${card.id}/overturn`, { note: '这条还有用' });
  expect(r.status).toBe(200);
  expect(r.body.spotCheck.status).toBe('overturned');
  expect(getMemory(db, x.id)!.status).toBe('active');
  const n = db.query("select payload from notifications where kind = 'overturned' and member_id = ?").get(a.id) as any;
  expect(JSON.parse(n.payload)).toMatchObject({ memoryId: x.id, action: 'delete', note: '这条还有用' });
  expect((await m.client.post(`/spot-checks/${card.id}/confirm`)).status).toBe(409);
});

test('curator 5 张中推翻 2 张（0.4 > 0.3）→ 自动暂停并通知管理员；之后直接模式只产生待确认；人类恢复，Agent 恢复 403', async () => {
  const { db, m } = await setup(0);
  patchSettings(db, { executionMode: 'direct' });
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const x = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: `待删 ${i}` }), sys);
    deleteMemory(db, CURATOR, x.id);
    ids.push(x.id);
  }
  const cards = (await m.client.get('/spot-checks?status=pending')).body.spotChecks;
  expect(cards).toHaveLength(5);
  for (const c of cards.slice(0, 3)) await m.client.post(`/spot-checks/${c.id}/confirm`);
  await m.client.post(`/spot-checks/${cards[3].id}/overturn`);
  expect(getSettings(db).aiRolePaused.curator).toBe(false); // 4 张已处理，不足 5
  await m.client.post(`/spot-checks/${cards[4].id}/overturn`);
  expect(getSettings(db).aiRolePaused.curator).toBe(true);
  const adminId = (db.query("select id from members where name = 'admin'").get() as any).id;
  const n = db.query("select payload from notifications where kind = 'ai-paused' and member_id = ?").all(adminId) as any[];
  expect(n.map((x) => JSON.parse(x.payload)).some((p) => p.role === 'curator')).toBe(true);
  expect((await m.bot.post('/ai/roles/curator/unpause')).status).toBe(403);
  expect((await ctx.admin.post('/ai/roles/curator/unpause')).status).toBe(200);
  expect(getSettings(db).aiRolePaused.curator).toBe(false);
  // 恢复后重新计窗口：再推翻一张不会立刻又被暂停
  const y = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '再删' }), sys);
  deleteMemory(db, CURATOR, y.id);
  const c2 = (await m.client.get('/spot-checks?status=pending')).body.spotChecks[0];
  await m.client.post(`/spot-checks/${c2.id}/overturn`);
  expect(getSettings(db).aiRolePaused.curator).toBe(false);
});

test('reviewer 被暂停后 auto 类型不再自动生效，而是待人工批准', async () => {
  const { db, a } = await setup(0.99);
  updateType(db, ctx.typeId('项目知识'), { approval: 'auto' });
  const { setAiRolePaused } = await import('../src/settings/store');
  setAiRolePaused(db, 'reviewer', true, { kind: 'human', memberId: 'x' });
  const r = await ctx.capture(a.bot);
  expect(r.body.kind).toBe('pending');
});
