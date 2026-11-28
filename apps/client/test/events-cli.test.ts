import { afterEach, beforeEach, expect, test } from 'bun:test';
import { insertMemory } from '../../server/src/memories/store';
import { raiseEvent } from '../../server/src/events/service';
import { newMemory, type TestServer } from '../../server/test/helpers';
import { main } from '../src/cli';
import { serverWithAgent, tempHome } from './local-helpers';

const t = tempHome('events-cli');
let s: TestServer | null = null;
beforeEach(() => t.setup());
afterEach(() => {
  s?.stop();
  s = null;
  t.teardown();
});

test('matriarch events 列出本项目待处理事件；events resolve 处理后不再列出', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  await ctx.admin.put(`/projects/${ctx.projectId}/roles`, { roles: [{ memberId: ctx.humanId, role: 'maintainer' }] });
  const m = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { title: '旧证据经验' }), { kind: 'system-ai', role: 'reviewer' });
  const id = raiseEvent(ctx.s.db, { type: 'evidence-invalid', projectId: ctx.projectId, memoryId: m.id, payload: { missing: ['src/Removed.ts'] } }, new Date());
  const out: string[] = [];
  const io = { cwd: t.repo, out: (x: string) => out.push(x), err: (x: string) => out.push(x) };
  expect(await main(['events'], io)).toBe(0);
  expect(out.join('\n')).toContain(id);
  expect(out.join('\n')).toContain('旧证据经验');
  out.length = 0;
  expect(await main(['events', '--type', 'missed-recall'], io)).toBe(0);
  expect(out.join('\n')).not.toContain(id);
  expect(await main(['events', 'resolve', id, 'dismiss', '--note', '文件已迁移'], io)).toBe(0);
  out.length = 0;
  await main(['events'], io);
  expect(out.join('\n')).not.toContain(id);
  expect(await main(['events', 'resolve', id, 'explode'], io)).toBe(2);
});
