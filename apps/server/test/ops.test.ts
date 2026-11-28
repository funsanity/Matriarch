import { afterEach, expect, test } from 'bun:test';
import { getTypeByName } from '../src/catalog/types';
import { undo } from '../src/audit/undo';
import { getMemory, insertMemory } from '../src/memories/store';
import { expireMemory, mergeMemories, promoteToStandard, rollbackMemory, updateContent } from '../src/memories/ops';
import { likeStats } from '../src/social/likes';
import { newMemory } from './helpers';
import { pipelineServer } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());
const sys = { kind: 'system-ai', role: 'reviewer' } as const;
const curator = { kind: 'system-ai', role: 'curator' } as const;

async function setup() {
  ctx = await pipelineServer();
  const a = await ctx.human('A', 'member');
  const m = await ctx.human('M', 'maintainer');
  const w = await ctx.human('W', 'member');
  const db = ctx.s.db;
  const to = insertMemory(db, newMemory(ctx.s, ctx.project.id, { authorId: w.id, title: '超时重试 A' }), sys);
  const from = insertMemory(db, newMemory(ctx.s, ctx.project.id, { authorId: w.id, title: '超时重试 B' }), sys);
  return { a, m, w, db, to, from, human: { kind: 'human', memberId: m.id } as const };
}

test('合并带新内容：来源 merged、目标版本 +1、点赞继承；撤销后全部回到合并前', async () => {
  const { a, db, to, from, human } = await setup();
  await a.client.post(`/memories/${from.id}/like`);
  const { auditId, memory } = mergeMemories(db, curator, to.id, [from.id], { content: { summary: '合并后的摘要' } });
  expect(memory.version).toBe(2);
  expect(memory.summary).toBe('合并后的摘要');
  expect(getMemory(db, from.id)!.status).toBe('merged');
  expect(getMemory(db, from.id)!.mergedInto).toBe(to.id);
  expect(likeStats(db, to.id).total).toBe(1);
  const g = db.query('select action, target, actor_kind from audit_log where id = ?').get(auditId) as any;
  expect(g).toEqual({ action: 'merge', target: to.id, actor_kind: 'system-ai' });

  undo(db, auditId, human);
  expect(getMemory(db, from.id)!.status).toBe('active');
  expect(getMemory(db, from.id)!.mergedInto).toBeNull();
  const back = getMemory(db, to.id)!;
  expect(back.summary).toBe(to.summary);
  expect(back.version).toBe(3);
  expect(likeStats(db, to.id).total).toBe(0);
  expect(likeStats(db, from.id).total).toBe(1);
  expect(() => undo(db, auditId, human)).toThrow(/已撤销/);
});

test('撤销合并：来源后来被人改了状态 → 409，且不做部分修改', async () => {
  const { db, to, from, human } = await setup();
  const third = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '超时重试 C' }), sys);
  const { auditId } = mergeMemories(db, human, to.id, [from.id, third.id]);
  db.run("update memories set status = 'recycled' where id = ?", [third.id]);
  expect(() => undo(db, auditId, human)).toThrow(/变化/);
  expect(getMemory(db, from.id)!.status).toBe('merged');
});

test('升级为标准：类型为团队标准，来源并入，来源作者收到 promoted；撤销后恢复', async () => {
  const { a, w, db, to, from, human } = await setup();
  await a.client.post(`/memories/${from.id}/favorite`);
  const content = { title: '网络请求统一超时重试规范', summary: '所有请求走 retry()', body: { ...to.body, solution: '统一 retry()' }, triggers: to.triggers };
  const { auditId, memory } = promoteToStandard(db, human, [to.id, from.id], content);
  expect(memory.typeId).toBe(getTypeByName(db, '团队标准')!.id);
  expect(memory.projectId).toBe(ctx.project.id);
  expect(memory.status).toBe('active');
  expect(getMemory(db, to.id)!.mergedInto).toBe(memory.id);
  const kinds = (db.query("select member_id, kind from notifications where kind = 'promoted'").all() as any[]);
  expect(kinds.map((k) => k.member_id)).toContain(w.id);
  expect(kinds.map((k) => k.member_id)).toContain(a.id); // 收藏者
  undo(db, auditId, human);
  expect(getMemory(db, memory.id)!.status).toBe('recycled');
  expect(getMemory(db, to.id)!.status).toBe('active');
  expect(getMemory(db, from.id)!.status).toBe('active');
});

test('升级为标准：来源跨项目时放到公共知识库；Agent 不能把团队标准并入', async () => {
  const { db, to, human } = await setup();
  const p2 = (await ctx.admin.post('/projects', { code: 'p2', name: 'p2' })).body.project;
  const other = insertMemory(db, newMemory(ctx.s, p2.id, { title: '另一个项目的重试' }), sys);
  const { memory } = promoteToStandard(db, human, [to.id, other.id], { title: '标准', summary: 's', body: to.body, triggers: to.triggers });
  const pub = (db.query("select id from projects where code = 'public'").get() as any).id;
  expect(memory.projectId).toBe(pub);
  const third = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '又一条' }), sys);
  expect(() => mergeMemories(db, curator, third.id, [memory.id])).toThrow(/人类/);
});

test('更新带基准版本：版本不一致 409；回滚到 v1 生成 v3，撤销回滚回到 v2 内容', async () => {
  const { db, to, human } = await setup();
  expect(() => updateContent(db, curator, to.id, { summary: 'x' }, 9, 'update')).toThrow(/版本/);
  const v2 = updateContent(db, curator, to.id, { summary: '第二版' }, 1, 'update').memory;
  expect(v2.version).toBe(2);
  const { auditId, memory } = rollbackMemory(db, human, to.id, 1);
  expect(memory.version).toBe(3);
  expect(memory.summary).toBe(to.summary);
  undo(db, auditId, human);
  const now = getMemory(db, to.id)!;
  expect(now.version).toBe(4);
  expect(now.summary).toBe('第二版');
});

test('过期可撤销；成组内部的 merge-source 不能单独撤销', async () => {
  const { db, to, from, human } = await setup();
  const { auditId } = expireMemory(db, curator, to.id);
  expect(getMemory(db, to.id)!.status).toBe('expired');
  undo(db, auditId, human);
  expect(getMemory(db, to.id)!.status).toBe('active');
  const third = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '超时重试 C' }), sys);
  mergeMemories(db, human, third.id, [from.id]);
  const src = db.query("select id from audit_log where action = 'merge-source' and target = ?").get(from.id) as any;
  expect(() => undo(db, src.id, human)).toThrow(/不支持/);
});

test('POST /memories/:id/rollback：维护者可回滚，普通成员 403', async () => {
  const { a, m, db, to } = await setup();
  updateContent(db, curator, to.id, { summary: '第二版' }, 1, 'update');
  expect((await a.client.post(`/memories/${to.id}/rollback`, { version: 1 })).status).toBe(403);
  const r = await m.client.post(`/memories/${to.id}/rollback`, { version: 1 });
  expect(r.status).toBe(200);
  expect(r.body.memory.summary).toBe(to.summary);
  expect(r.body.auditId).toBeTruthy();
  expect((await m.client.post(`/memories/${to.id}/rollback`, { version: 99 })).status).toBe(404);
});

test('升级为标准时来源作者只收到 promoted，不再重复收到 merged', async () => {
  const { w, db, to, from, human } = await setup();
  promoteToStandard(db, human, [to.id, from.id], { title: '标准', summary: 's', body: to.body, triggers: to.triggers });
  const kinds = (db.query('select kind from notifications where member_id = ?').all(w.id) as any[]).map((r) => r.kind);
  expect(kinds).toContain('promoted');
  expect(kinds).not.toContain('merged');
});
