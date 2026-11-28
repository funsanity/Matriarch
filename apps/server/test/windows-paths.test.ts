import { afterEach, expect, test } from 'bun:test';
import { getMemory, insertMemory, updateMemory } from '../src/memories/store';
import { newMemory, startTestServer, type TestServer } from './helpers';

let s: TestServer | null = null;
afterEach(() => {
  s?.stop();
  s = null;
});
const sys = { kind: 'system-ai', role: 'reviewer' } as const;

test('记忆证据路径统一保存为 /（Windows 反斜杠写法 src\\a.ts → src/a.ts），更新内容时同样规范', async () => {
  s = await startTestServer();
  const admin = await s.login('admin', '7410');
  const projectId = (await (await fetch(`${s.url}/api/v1/projects`, { method: 'POST', headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: JSON.stringify({ code: 'g', name: 'g' }) })).json()).project.id;
  const m = insertMemory(s.db, newMemory(s, projectId, { evidence: [{ path: 'src\\ui\\a.ts', lines: '3-5' }, { path: './b.ts' }] }), sys);
  expect(m.evidence).toEqual([{ path: 'src/ui/a.ts', lines: '3-5' }, { path: 'b.ts' }]);
  expect(getMemory(s.db, m.id)!.evidence).toEqual([{ path: 'src/ui/a.ts', lines: '3-5' }, { path: 'b.ts' }]);
  const next = updateMemory(s.db, m.id, { evidence: [{ path: 'lib\\c.ts' }] }, 1, sys);
  expect(next.evidence).toEqual([{ path: 'lib/c.ts' }]);
  expect(getMemory(s.db, m.id)!.evidence).toEqual([{ path: 'lib/c.ts' }]);
});
