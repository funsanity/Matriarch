import { afterEach, expect, test } from 'bun:test';
import { getTypeByName } from '../src/catalog/types';
import { createProposal, getProposal } from '../src/curator/proposals';
import { raiseEvent } from '../src/events/service';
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
