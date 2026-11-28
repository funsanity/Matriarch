import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestServer } from '../../server/test/helpers';
import { installModels } from '../../server/test/pipeline-helpers';
import { Api } from '../src/api/client';
import { homePath } from '../src/config/home';
import { emptyBody, PersonalStore, saveReturnedAsPersonal } from '../src/personal/store';
import { serverWithAgent, tempHome } from './local-helpers';

const t = tempHome('personal');
let s: TestServer | null = null;
beforeEach(() => t.setup());
afterEach(() => {
  s?.stop();
  s = null;
  t.teardown();
});

const body = { ...emptyBody(), problem: '按钮被遮挡', solution: '挂 SafeArea', verification: '真机通过' };

test('个人记忆写在 MATRIARCH_HOME 下，且没有任何网络请求', () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    throw new Error('no network');
  }) as any;
  try {
    const m = PersonalStore.save('game', { title: '刘海', summary: '挂 SafeArea', body, evidence: [{ path: 'assets/ui/TopBar.ts' }] });
    expect(m.file.startsWith(homePath('personal', 'game'))).toBe(true);
    expect(existsSync(m.file)).toBe(true);
    expect(PersonalStore.list('game').map((x) => x.title)).toEqual(['刘海']);
    expect(PersonalStore.list('game')[0]!.body.solution).toBe('挂 SafeArea');
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(calls).toBe(0);
});

test('证据缺失时 share 抛 EVIDENCE_MISSING', async () => {
  const m = PersonalStore.save('game', { title: '刘海', summary: 's', body, evidence: [{ path: 'assets/ui/Gone.ts' }] });
  const api = new Api({ server: 'http://127.0.0.1:9', token: 'x' }, { timeoutMs: 200 });
  const err = await PersonalStore.share('game', m.file, { repoRoot: t.repo, api, projectId: 'p' }).catch((e) => e);
  expect(err.code).toBe('EVIDENCE_MISSING');
  expect(err.message).toContain('assets/ui/Gone.ts');
});

test('share：附上证据文件当前内容，走 /drafts → /share', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  installModels(ctx.s);
  mkdirSync(join(t.repo, 'assets/ui'), { recursive: true });
  writeFileSync(join(t.repo, 'assets/ui/TopBar.ts'), 'bar.addComponent(SafeArea);\n');
  const m = PersonalStore.save('game', { title: '刘海', summary: '挂 SafeArea', body, evidence: [{ path: 'assets/ui/TopBar.ts' }] });
  const r = await PersonalStore.share('game', m.file, { repoRoot: t.repo, api: new Api(ctx.binding.profile), projectId: ctx.projectId });
  expect(r.kind).toBe('pending');
  const mem = ctx.s.db.query('select title from memories where id = ?').get((r as any).memoryId) as any;
  expect(mem.title).toBe('刘海');
});

test('收到 returned-to-author 通知后可一键存为个人记忆', () => {
  const n = {
    id: 'n1', seq: 1, kind: 'returned-to-author' as const, createdAt: '', readAt: null, profile: 'bot', project: 'game',
    payload: { score: 40, comments: '不可复用', candidate: { title: '被退回的经验', summary: '摘要', body, evidence: [{ path: 'src/a.ts' }] } },
  };
  const saved = saveReturnedAsPersonal('game', n);
  expect(saved.title).toBe('被退回的经验');
  expect(PersonalStore.list('game')[0]!.evidence).toEqual([{ path: 'src/a.ts' }]);
  expect(() => saveReturnedAsPersonal('game', { ...n, kind: 'deleted' as const })).toThrow();
});
