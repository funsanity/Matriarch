import { afterEach, expect, test } from 'bun:test';
import { undo } from '../src/audit/undo';
import { getTypeByName } from '../src/catalog/types';
import { commandQuery } from '../src/curator/command';
import { getProposal } from '../src/curator/proposals';
import { getMemory, insertMemory, updateMemory } from '../src/memories/store';
import type { ModelRequest } from '../src/models/types';
import { fakeEmbedder } from '../src/search/embed';
import { backfill } from '../src/search/vectors';
import { installCurator } from './curator-helpers';
import { newMemory } from './helpers';
import { pipelineServer } from './pipeline-helpers';

let ctx: Awaited<ReturnType<typeof pipelineServer>>;
afterEach(() => ctx?.s.stop());
const sys = { kind: 'system-ai', role: 'reviewer' } as const;

async function setup() {
  ctx = await pipelineServer();
  const db = ctx.s.db;
  const a = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '超时重试 A', triggers: { files: [], errorSignatures: [], keywords: ['超时'] } }), sys);
  const b = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '超时重试 B', triggers: { files: [], errorSignatures: [], keywords: ['超时'] } }), sys);
  const other = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '刘海屏下顶栏按钮被遮挡' }), sys);
  const m = await ctx.human('M', 'maintainer');
  const u = await ctx.human('U', 'member');
  return { db, a, b, other, m, u };
}

test('commandQuery 去掉指令词，保留主题词', () => {
  expect(commandQuery('把讲超时重试的几条合并')).toContain('超时重试');
  expect(commandQuery('把 shop_server 里讲超时重试的几条合并').split(/\s+/)).toContain('shop_server');
});

test('"把讲超时重试的几条合并" → 预览 1 条 merge 建议，记忆未变；确认后合并、审计可撤销', async () => {
  const { db, a, b, other, m } = await setup();
  let prompt = '';
  const cur = installCurator(ctx.s, (ids, req: ModelRequest) => {
    prompt = req.user;
    return { reply: '找到 2 条讲超时重试的记忆，建议合并。', suggestions: [{ kind: 'merge', ids: [a.id, b.id], reason: '讲同一件事', content: null }] };
  });
  const r = await m.client.post('/curator/commands', { text: '把讲超时重试的几条合并', projectId: ctx.project.id });
  expect(r.status).toBe(200);
  expect(cur.requests).toHaveLength(1);
  expect(prompt).toContain('把讲超时重试的几条合并');
  expect(prompt).toContain(a.id);
  expect(prompt).toContain(b.id);
  expect(prompt).not.toContain(other.id);
  expect(r.body.command).toMatchObject({ status: 'preview', projectId: ctx.project.id, createdBy: m.id, text: '把讲超时重试的几条合并' });
  expect(r.body.reply).toContain('建议合并');
  expect(r.body.proposals).toHaveLength(1);
  expect(r.body.proposals[0]).toMatchObject({ kind: 'merge', memoryIds: [a.id, b.id], status: 'proposed' });
  expect(r.body.proposals[0].memories.map((x: any) => x.title)).toEqual(['超时重试 A', '超时重试 B']);
  expect(r.body.command.proposalIds).toEqual([r.body.proposals[0].id]);
  expect(getMemory(db, b.id)!.status).toBe('active');
  // 预览不产生待处理事件
  expect((db.query("select count(*) n from events where type = 'review-suggestion'").get() as any).n).toBe(0);

  const list = await m.client.get(`/curator/commands?project=${ctx.project.id}`);
  expect(list.body.commands.map((c: any) => c.id)).toEqual([r.body.command.id]);

  const ok = await m.client.post(`/curator/commands/${r.body.command.id}/confirm`);
  expect(ok.status).toBe(200);
  expect(ok.body.command.status).toBe('confirmed');
  expect(ok.body.command.decidedAt).toBeTruthy();
  expect(ok.body.proposals[0].status).toBe('applied');
  expect(getMemory(db, b.id)!.status).toBe('merged');
  const audit = db.query("select id, actor from audit_log where action = 'merge'").get() as any;
  expect(JSON.parse(audit.actor)).toEqual({ kind: 'human', memberId: m.id });
  undo(db, audit.id, { kind: 'human', memberId: m.id });
  expect(getMemory(db, b.id)!.status).toBe('active');
  expect((await m.client.post(`/curator/commands/${r.body.command.id}/confirm`)).status).toBe(409);
  // 运行记录（kind=command）
  const run = db.query("select * from review_runs where kind = 'command'").get() as any;
  expect(run.status).toBe('done');
  expect(getProposal(db, r.body.proposals[0].id)!.runId).toBe(run.id);
});

test('取消 → 建议 rejected，命令 cancelled', async () => {
  const { db, a, b, m } = await setup();
  installCurator(ctx.s, () => ({ reply: '', suggestions: [{ kind: 'merge', ids: [a.id, b.id], reason: '重复', content: null }] }));
  const r = await m.client.post('/curator/commands', { text: '合并超时重试', projectId: ctx.project.id });
  expect(r.body.reply).toContain('合并');
  const c = await m.client.post(`/curator/commands/${r.body.command.id}/cancel`);
  expect(c.status).toBe(200);
  expect(c.body.command.status).toBe('cancelled');
  expect(getProposal(db, r.body.proposals[0].id)!.status).toBe('rejected');
  expect(getMemory(db, b.id)!.status).toBe('active');
  expect((await m.client.post(`/curator/commands/${r.body.command.id}/confirm`)).status).toBe(409);
});

test('确认时其中一条已被改 → 整体失败且不留部分修改', async () => {
  const { db, a, b, other, m } = await setup();
  installCurator(ctx.s, () => ({
    reply: '',
    suggestions: [
      { kind: 'merge', ids: [a.id, b.id], reason: '重复', content: null },
      { kind: 'update', ids: [other.id], reason: '补充', content: { summary: '新摘要' } },
    ],
  }));
  const r = await m.client.post('/curator/commands', { text: '整理一下超时重试和顶栏', projectId: ctx.project.id });
  expect(r.body.proposals).toHaveLength(2);
  updateMemory(db, other.id, { summary: '有人改过' }, 1, { kind: 'human', memberId: m.id });
  const ok = await m.client.post(`/curator/commands/${r.body.command.id}/confirm`);
  expect(ok.status).toBe(200);
  expect(ok.body.command.status).toBe('failed');
  expect(ok.body.error).toContain('过时');
  expect(getMemory(db, b.id)!.status).toBe('active');
  expect(getMemory(db, a.id)!.version).toBe(1);
  expect(getMemory(db, other.id)!.summary).toBe('有人改过');
  const statuses = ok.body.proposals.map((p: any) => p.status).sort();
  expect(statuses).toEqual(['rejected', 'stale']);
  expect((db.query("select count(*) n from audit_log where action = 'merge'").get() as any).n).toBe(0);
});

test('执行到一半失败（Agent 不能删团队标准）→ 已执行的合并全部回滚', async () => {
  const { db, a, b, m } = await setup();
  const std = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '超时重试标准', typeId: getTypeByName(db, '团队标准')!.id }), sys);
  installCurator(ctx.s, () => ({
    reply: '',
    suggestions: [
      { kind: 'merge', ids: [a.id, b.id], reason: '重复', content: { summary: '合并后的摘要' } },
      { kind: 'delete', ids: [std.id], reason: '过时', content: null },
    ],
  }));
  const r = await m.bot.post('/curator/commands', { text: '合并超时重试，删掉过时的标准', projectId: ctx.project.id });
  expect(r.body.proposals).toHaveLength(2);
  const ok = await m.bot.post(`/curator/commands/${r.body.command.id}/confirm`);
  expect(ok.body.command.status).toBe('failed');
  expect(ok.body.error).toContain('人类');
  expect(getMemory(db, b.id)!.status).toBe('active');
  expect(getMemory(db, a.id)!.summary).not.toBe('合并后的摘要');
  expect(getMemory(db, a.id)!.version).toBe(1);
  expect(getMemory(db, std.id)!.status).toBe('active');
  expect(ok.body.proposals.every((p: any) => p.status === 'rejected')).toBe(true);
});

test('普通成员 → 403；不传项目时按指令里的项目代码定位；无项目时仅限有权限的项目', async () => {
  const { a, b, m, u } = await setup();
  installCurator(ctx.s, () => ({ reply: '', suggestions: [{ kind: 'merge', ids: [a.id, b.id], reason: '重复', content: null }] }));
  expect((await u.client.post('/curator/commands', { text: '把讲超时重试的几条合并', projectId: ctx.project.id })).status).toBe(403);
  expect((await u.client.post('/curator/commands', { text: '把 game 里讲超时重试的几条合并' })).status).toBe(403);
  expect((await u.client.post('/curator/commands', { text: '把讲超时重试的几条合并' })).status).toBe(403);
  const r = await m.client.post('/curator/commands', { text: '把 game 里讲超时重试的几条合并' });
  expect(r.status).toBe(200);
  expect(r.body.command.projectId).toBe(ctx.project.id);
  expect(r.body.proposals).toHaveLength(1);
  expect((await u.client.post(`/curator/commands/${r.body.command.id}/confirm`)).status).toBe(403);
  expect((await u.client.post(`/curator/commands/${r.body.command.id}/cancel`)).status).toBe(403);
  expect((await u.client.get(`/curator/commands?project=${ctx.project.id}`)).status).toBe(403);
  expect((await u.client.get('/curator/commands')).body.commands).toEqual([]);
  expect((await ctx.admin.get('/curator/commands')).body.commands).toHaveLength(1);
});

test('I2 指令的模型调用期间人类改了候选记忆 → 涉及它的建议丢弃，baseVersions 取自提示快照', async () => {
  const { db, a, b, m } = await setup();
  installCurator(ctx.s, () => {
    updateMemory(db, a.id, { title: '人刚改的标题' }, 1, { kind: 'human', memberId: m.id });
    return { reply: '', suggestions: [{ kind: 'merge', ids: [a.id, b.id], reason: '重复', content: null }] };
  });
  const r = await m.client.post('/curator/commands', { text: '把讲超时重试的几条合并', projectId: ctx.project.id });
  expect(r.status).toBe(200);
  expect(r.body.proposals).toHaveLength(0);
  expect(r.body.reply).toContain('丢弃');
  const run = db.query("select summary from review_runs where kind = 'command'").get() as any;
  expect(JSON.parse(run.summary).dropped).toBe(1);
});

test('I7 指令候选用混合检索：同义表述（卡住 ≈ 超时）也能进候选；没有向量模型时退回关键词', async () => {
  const { db, a, m } = await setup();
  const syn = insertMemory(db, newMemory(ctx.s, ctx.project.id, { title: '接口卡住要加抖动', summary: '请求卡住时退避', tags: [], triggers: { files: [], errorSignatures: [], keywords: [] } }), sys);
  let prompt = '';
  installCurator(ctx.s, (_ids, req: ModelRequest) => {
    prompt = req.user;
    return { reply: '', suggestions: [] };
  });
  expect((await m.client.post('/curator/commands', { text: '把讲超时的几条合并', projectId: ctx.project.id })).status).toBe(200);
  expect(prompt).toContain(a.id);
  expect(prompt).not.toContain(syn.id);
  const emb = fakeEmbedder([['超时', '卡住']]);
  await backfill(db, emb);
  ctx.s.deps.embedder = emb;
  expect((await m.client.post('/curator/commands', { text: '把讲超时的几条合并', projectId: ctx.project.id })).status).toBe(200);
  expect(prompt).toContain(a.id);
  expect(prompt).toContain(syn.id);
});
