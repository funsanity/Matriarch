import { afterEach, expect, test } from 'bun:test';
import { getTypeByName } from '../src/catalog/types';
import { createProposal, getProposal } from '../src/curator/proposals';
import { raiseEvent } from '../src/events/service';
import { promoteToStandard, updateContent } from '../src/memories/ops';
import { getMemory, insertMemory, updateMemory } from '../src/memories/store';
import { newMemory } from './helpers';
import { pipelineServer } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());
const sys = { kind: 'system-ai', role: 'reviewer' } as const;

async function setup(o: { standard?: boolean } = {}) {
  ctx = await pipelineServer();
  const db = ctx.s.db;
  const typeId = o.standard ? getTypeByName(db, '团队标准')!.id : undefined;
  const a = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '超时重试 A' }), sys);
  const b = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '超时重试 B', ...(typeId ? { typeId } : {}) }), sys);
  const p = createProposal(db, {
    runId: null, projectId: ctx.project.id, kind: 'merge', memoryIds: [a.id, b.id], content: null, reason: '重复',
    mustConfirm: false, mustReason: null, baseVersions: { [a.id]: 1, [b.id]: 1 },
  }, new Date());
  const ev = raiseEvent(db, { type: 'review-suggestion', projectId: ctx.project.id, memoryId: a.id, payload: { proposalId: p.id }, dedupeKey: `review-suggestion:${p.id}` });
  const m = await ctx.human('M', 'maintainer');
  const u = await ctx.human('U', 'member');
  return { db, a, b, p, ev, m, u };
}

test('维护者确认 merge 建议 → applied，事件关闭，审计 actor 为维护者；普通成员 403', async () => {
  const { db, b, p, ev, m, u } = await setup();
  expect((await u.client.post(`/proposals/${p.id}/apply`)).status).toBe(403);
  const list = await m.client.get(`/proposals?project=${ctx.project.id}&status=proposed`);
  expect(list.body.proposals.map((x: any) => x.id)).toEqual([p.id]);
  expect(list.body.proposals[0].memories.map((x: any) => x.title)).toEqual(['超时重试 A', '超时重试 B']);
  const r = await m.client.post(`/proposals/${p.id}/apply`);
  expect(r.status).toBe(200);
  expect(r.body.proposal.status).toBe('applied');
  expect(getMemory(db, b.id)!.status).toBe('merged');
  expect((db.query('select status from events where id = ?').get(ev) as any).status).toBe('resolved');
  const audit = db.query("select actor from audit_log where action = 'merge'").get() as any;
  expect(JSON.parse(audit.actor)).toEqual({ kind: 'human', memberId: m.id });
  expect((await m.client.post(`/proposals/${p.id}/apply`)).status).toBe(409);
});

test('确认前记忆被改 → 409 且 status=stale，不做任何修改', async () => {
  const { db, a, b, p, m } = await setup();
  updateMemory(db, b.id, { summary: '有人改过' }, 1, { kind: 'human', memberId: m.id });
  const r = await m.client.post(`/proposals/${p.id}/apply`);
  expect(r.status).toBe(409);
  expect(r.body.code).toBe('STALE');
  expect(getProposal(db, p.id)!.status).toBe('stale');
  expect(getMemory(db, b.id)!.status).toBe('active');
  expect(getMemory(db, a.id)!.version).toBe(1);
});

test('拒绝建议 → rejected，事件关闭；经事件处理也可确认 / 拒绝', async () => {
  const { db, p, ev, m } = await setup();
  const r = await m.client.post(`/proposals/${p.id}/reject`, { note: '不是同一件事' });
  expect(r.body.proposal.status).toBe('rejected');
  expect((db.query('select status, resolution from events where id = ?').get(ev) as any)).toEqual({ status: 'resolved', resolution: 'reject: 不是同一件事' });
});

test('经事件 resolve apply 执行建议', async () => {
  const { db, b, p, ev, m } = await setup();
  expect((await m.client.post(`/events/${ev}/resolve`, { action: 'apply' })).status).toBe(200);
  expect(getProposal(db, p.id)!.status).toBe('applied');
  expect(getMemory(db, b.id)!.status).toBe('merged');
});

test('Agent 维护者确认涉及团队标准的合并 → HUMAN_ONLY；人类可以', async () => {
  const { db, b, p, m } = await setup({ standard: true });
  const r = await m.bot.post(`/proposals/${p.id}/apply`);
  expect(r.status).toBe(403);
  expect(r.body.code).toBe('HUMAN_ONLY');
  expect(getProposal(db, p.id)!.status).toBe('proposed');
  expect((await m.client.post(`/proposals/${p.id}/apply`)).status).toBe(200);
  expect(getMemory(db, b.id)!.status).toBe('merged');
});

test('I5 Agent 执行涉及团队标准的建议（合并到标准 / 更新 / 过期，含经事件）→ HUMAN_ONLY', async () => {
  const { db, a, m } = await setup();
  const std = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '标准', typeId: getTypeByName(db, '团队标准')!.id }), sys);
  const mk = (kind: 'merge' | 'update' | 'expire', ids: string[], content: any = null) => createProposal(db, {
    runId: null, projectId: ctx.project.id, kind, memoryIds: ids, content, reason: 'x', mustConfirm: true, mustReason: '涉及团队标准',
    baseVersions: Object.fromEntries(ids.map((id) => [id, 1])),
  }, new Date());
  const intoStd = mk('merge', [std.id, a.id]);
  const r1 = await m.bot.post(`/proposals/${intoStd.id}/apply`);
  expect(r1.status).toBe(403);
  expect(r1.body.code).toBe('HUMAN_ONLY');
  expect(getMemory(db, a.id)!.status).toBe('active');
  const upd = mk('update', [std.id], { title: 'Agent 改的标准' });
  expect((await m.bot.post(`/proposals/${upd.id}/apply`)).body.code).toBe('HUMAN_ONLY');
  expect(getMemory(db, std.id)!.title).toBe('标准');
  const exp = mk('expire', [std.id]);
  const ev = raiseEvent(db, { type: 'review-suggestion', projectId: ctx.project.id, memoryId: std.id, payload: { proposalId: exp.id }, dedupeKey: `review-suggestion:${exp.id}` });
  const r3 = await m.bot.post(`/events/${ev}/resolve`, { action: 'apply' });
  expect(r3.status).toBe(403);
  expect(getMemory(db, std.id)!.status).toBe('active');
  expect(getProposal(db, exp.id)!.status).toBe('proposed');
  // 人类可以
  expect((await m.client.post(`/proposals/${upd.id}/apply`)).status).toBe(200);
});

test('I5 Agent 撤销升级（会把标准送进回收站）或撤销对团队标准的修改 → HUMAN_ONLY；人类可以', async () => {
  const { db, a, b, m } = await setup();
  const human = { kind: 'human', memberId: m.id } as const;
  const content = { title: '超时统一重试三次', summary: '摘要', body: getMemory(db, a.id)!.body, triggers: getMemory(db, a.id)!.triggers };
  const { auditId, memory: std } = promoteToStandard(db, human, [a.id, b.id], content);
  const r = await m.bot.post(`/memories/${std.id}/undo/${auditId}`);
  expect(r.status).toBe(403);
  expect(r.body.code).toBe('HUMAN_ONLY');
  expect(getMemory(db, std.id)!.status).toBe('active');
  expect((await m.client.post(`/memories/${std.id}/undo/${auditId}`)).status).toBe(200);
  expect(getMemory(db, a.id)!.status).toBe('active');
  const std2 = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '标准 2', typeId: getTypeByName(db, '团队标准')!.id }), sys);
  const upd = updateContent(db, human, std2.id, { summary: '人改的摘要' }, std2.version, 'update');
  expect((await m.bot.post(`/memories/${std2.id}/undo/${upd.auditId}`)).body.code).toBe('HUMAN_ONLY');
  expect(getMemory(db, std2.id)!.summary).toBe('人改的摘要');
  expect((await m.client.post(`/memories/${std2.id}/undo/${upd.auditId}`)).status).toBe(200);
});

test('复审记录：/proposals?memory= 只返回涉及该记忆的建议；记忆详情带整理评价', async () => {
  const { db, a, b, p, m } = await setup();
  const c = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '无关' }), sys);
  createProposal(db, { runId: null, projectId: ctx.project.id, kind: 'delete', memoryIds: [c.id], content: null, reason: '过时', mustConfirm: false, mustReason: null, baseVersions: { [c.id]: 1 } }, new Date());
  const r = await m.client.get(`/proposals?project=${ctx.project.id}&memory=${b.id}`);
  expect(r.body.proposals.map((x: any) => x.id)).toEqual([p.id]);
  const verdict = { health: 45, purpose: '说明用途', stillValid: true, notes: '与 B 重复', kinds: ['merge'], at: '2026-11-28T03:00:00.000Z' };
  db.run('update memories set curator_verdict = ? where id = ?', [JSON.stringify(verdict), a.id]);
  expect((await m.client.get(`/memories/${a.id}`)).body.curatorVerdict).toEqual(verdict);
  expect((await m.client.get(`/memories/${c.id}`)).body.curatorVerdict).toBeNull();
});
