import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createProposal } from '../../server/src/curator/proposals';
import { insertMemory } from '../../server/src/memories/store';
import { newMemory, type TestServer } from '../../server/test/helpers';
import { main } from '../src/cli';
import { serverWithAgent, tempHome } from './local-helpers';

const t = tempHome('review-cli');
let s: TestServer | null = null;
beforeEach(() => t.setup());
afterEach(() => {
  s?.stop();
  s = null;
  t.teardown();
});
const sys = { kind: 'system-ai', role: 'reviewer' } as const;

test('matriarch review proposals 列出建议；review apply / reject 处理；用法错误返回 2', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  await ctx.admin.put(`/projects/${ctx.projectId}/roles`, { roles: [{ memberId: ctx.humanId, role: 'maintainer' }] });
  const a = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { title: '重试 A' }), sys);
  const b = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { title: '重试 B' }), sys);
  const mk = (ids: string[]) => createProposal(ctx.s.db, {
    runId: null, projectId: ctx.projectId, kind: 'merge', memoryIds: ids, content: null, reason: '讲同一件事', mustConfirm: false, mustReason: null,
    baseVersions: Object.fromEntries(ids.map((id) => [id, 1])),
  }, new Date());
  const p1 = mk([a.id, b.id]);
  const out: string[] = [];
  const io = { cwd: t.repo, out: (x: string) => out.push(x), err: (x: string) => out.push(x) };
  expect(await main(['review', 'proposals'], io)).toBe(0);
  expect(out.join('\n')).toContain(p1.id);
  expect(out.join('\n')).toContain('讲同一件事');
  expect(await main(['review', 'reject', p1.id, '--note', '不是同一件事'], io)).toBe(0);
  const p2 = mk([a.id, b.id]);
  expect(await main(['review', 'apply', p2.id], io)).toBe(0);
  expect((ctx.s.db.query('select status from memories where id = ?').get(b.id) as any).status).toBe('merged');
  expect(await main(['review', 'explode'], io)).toBe(2);
});

test('matriarch review start --ids：先打印预计调用次数，等运行结束打印汇总', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  await ctx.admin.put(`/projects/${ctx.projectId}/roles`, { roles: [{ memberId: ctx.humanId, role: 'maintainer' }] });
  const { installCurator } = await import('../../server/test/curator-helpers');
  const a = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { title: '重试 A' }), sys);
  const b = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { title: '重试 B' }), sys);
  installCurator(ctx.s, (ids) => ({ assessments: [], suggestions: [{ kind: 'merge', ids: [a.id, b.id], reason: '重复' }].filter(() => ids.length === 2) }));
  const out: string[] = [];
  const io = { cwd: t.repo, out: (x: string) => out.push(x), err: (x: string) => out.push(x) };
  expect(await main(['review', 'start', '--ids', `${a.id},${b.id}`], io)).toBe(0);
  const all = out.join('\n');
  expect(all).toContain('共 2 条，预计模型调用 1 次');
  expect(all).toContain('审查 2 条');
  expect(all).toContain('合并 1');
  expect(all).toContain('待确认的建议全部执行后还可减少 1 条');
});
