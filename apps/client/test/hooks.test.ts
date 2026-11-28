import { afterEach, beforeEach, expect, test } from 'bun:test';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { RecallEntry } from '@matriarch/shared/types';
import { saveProfile } from '../src/config/profiles';
import { writeBinding } from '../src/config/binding';
import { homePath } from '../src/config/home';
import { handleHook } from '../src/hooks/entry';
import { RecallIndex } from '../src/local/recall-index';
import { tempHome } from './local-helpers';

const t = tempHome('hooks');
beforeEach(() => {
  t.setup();
  saveProfile({ name: 'bot', server: 'http://127.0.0.1:9', kind: 'agent', memberId: 'agent-1', token: 'tok' });
  writeBinding(t.repo, { project: 'game', profile: 'bot' });
});
afterEach(() => t.teardown());

function entry(id: string, o: Partial<RecallEntry> = {}): RecallEntry {
  return {
    id, projectId: 'p1', version: 1, title: `标题${id}`, summary: `摘要${id}`, typeId: 't', appliesTo: [], likes: 0, quality: 0,
    triggers: { files: [], errorSignatures: [], keywords: [] }, ...o,
  };
}

function seedIndex(entries: RecallEntry[], budget: Partial<RecallIndex['budget']> = {}) {
  const idx = RecallIndex.load('game');
  idx.projectId = 'p1';
  idx.apply({ upserts: entries, removed: [] });
  idx.budget = { ...idx.budget, ...budget };
  idx.save();
}

const run = (event: string, input: Record<string, unknown>, tool: 'claude' | 'codex' = 'claude') =>
  handleHook(tool, event, { session_id: 'S1', cwd: t.repo, hook_event_name: event, ...input });
const ctxOf = (out: string) => (out ? JSON.parse(out).hookSpecificOutput?.additionalContext ?? '' : '');

function queued(kind: string): any[] {
  const dir = homePath('queue');
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8'))).filter((x) => x.kind === kind);
  } catch {
    return [];
  }
}

test('pre-edit：仓库子目录下的绝对路径命中 triggers.files → 注入标题与"你正在改…"；仓库外文件无输出', async () => {
  seedIndex([entry('m1', { title: '刘海屏顶栏被遮挡', triggers: { files: ['assets/scripts/ui/*.ts'], errorSignatures: [], keywords: [] } })]);
  const out = await run('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: join(t.repo, 'assets/scripts/ui/TopBar.ts') } });
  const ctx = ctxOf(out);
  expect(JSON.parse(out).hookSpecificOutput.hookEventName).toBe('PreToolUse');
  expect(ctx).toContain('刘海屏顶栏被遮挡');
  expect(ctx).toContain('你正在改 assets/scripts/ui/TopBar.ts');
  expect(ctx).toContain('get_memory m1');
  expect(await run('PreToolUse', { session_id: 'S2', tool_name: 'Edit', tool_input: { file_path: resolve(t.root, 'elsewhere/assets/scripts/ui/TopBar.ts') } })).toBe('');
  expect(queued('reads')).toHaveLength(1);
  expect(queued('reads')[0].body.entries[0]).toMatchObject({ kind: 'inject', recallKind: 'pre-edit', memoryIds: ['m1'] });
});

test('同一记忆第二次 pre-edit 不再注入；超过 perSessionMax 不再注入', async () => {
  const many = Array.from({ length: 5 }, (_, i) => entry(`f${i}`, { triggers: { files: [`src/f${i}.ts`], errorSignatures: [], keywords: [] } }));
  seedIndex([entry('m1', { triggers: { files: ['src/a.ts'], errorSignatures: [], keywords: [] } }), ...many], { perSessionMax: 3 });
  const edit = (p: string) => run('PreToolUse', { tool_name: 'Write', tool_input: { file_path: join(t.repo, p) } });
  expect(ctxOf(await edit('src/a.ts'))).toContain('标题m1');
  expect(await edit('src/a.ts')).toBe('');
  expect(ctxOf(await edit('src/f0.ts'))).toContain('标题f0');
  expect(ctxOf(await edit('src/f1.ts'))).toContain('标题f1');
  expect(await edit('src/f2.ts')).toBe('');
});

test('post-tool：Bash 输出含已知报错 → 注入"这个错误团队遇到过"', async () => {
  seedIndex([entry('e1', { title: '重试次数多一次', triggers: { files: [], errorSignatures: ['Error: expected 3 calls, received 4'], keywords: [] } })]);
  const out = await run('PostToolUseFailure', { tool_name: 'Bash', tool_input: { command: 'npm test' }, error: 'Exit code 1\nFAIL x\n    Error: expected 3 calls, received 4' });
  expect(JSON.parse(out).hookSpecificOutput.hookEventName).toBe('PostToolUseFailure');
  expect(ctxOf(out)).toContain('这个错误团队遇到过');
  expect(ctxOf(out)).toContain('重试次数多一次');
});

test('prompt：提示文本提到关键词 → 召回；无关提示无输出', async () => {
  seedIndex([entry('k1', { title: '安全区适配', triggers: { files: [], errorSignatures: [], keywords: ['SafeArea', '刘海'] } })]);
  expect(ctxOf(await run('UserPromptSubmit', { prompt: '帮我修一下刘海屏上顶栏的问题' }))).toContain('安全区适配');
  expect(await run('UserPromptSubmit', { session_id: 'S9', prompt: '写一个排序函数' })).toBe('');
});

test('prompt：英文常用词（a / fix / the）不会因子串命中而召回无关记忆；真正提到的词仍能召回', async () => {
  seedIndex([entry('c1', { title: 'Cart rounding', summary: 'Always round half up when totals are computed', triggers: { files: ['src/cart.ts'], errorSignatures: [], keywords: ['toFixed'] } })]);
  expect(await run('UserPromptSubmit', { session_id: 'E1', prompt: 'please fix a typo in the README' })).toBe('');
  expect(ctxOf(await run('UserPromptSubmit', { session_id: 'E2', prompt: 'the cart total looks off' }))).toContain('Cart rounding');
});

test('session-end：先失败后成功的会话 → 输出 capture 提示，队列中有 report 且 failThenFix 非空', async () => {
  seedIndex([]);
  const steps = JSON.parse(readFileSync(resolve('apps/client/test/fixtures/hooks/fail-then-fix.json'), 'utf8').replaceAll('__REPO__', t.repo));
  let last = '';
  for (const s of steps) last = await handleHook('claude', s.hook_event_name, { cwd: t.repo, ...s });
  const out = JSON.parse(last);
  expect(out.decision).toBe('block');
  expect(out.reason).toContain('npm test -- src/net/Retry.test.ts');
  expect(out.reason).toContain('capture_memory');
  const reports = queued('report');
  expect(reports).toHaveLength(1);
  expect(reports[0].body.verdict.failThenFix.command).toContain('npm test');
  expect(reports[0].body.projectId).toBe('p1');
  // 已提示过的同一命令、或 stop_hook_active 时不再阻止
  expect(await handleHook('claude', 'Stop', { cwd: t.repo, session_id: 'fx-1', stop_hook_active: false })).toBe('');
  expect(await handleHook('claude', 'Stop', { cwd: t.repo, session_id: 'fx-2', stop_hook_active: true })).toBe('');
});

test('codex 使用相同事件名与输出格式', async () => {
  seedIndex([entry('m1', { triggers: { files: ['src/a.ts'], errorSignatures: [], keywords: [] } })]);
  const out = await run('PreToolUse', { tool_name: 'apply_patch', tool_input: { file_path: join(t.repo, 'src/a.ts') } }, 'codex');
  expect(ctxOf(out)).toContain('标题m1');
});

test('索引文件被删、未绑定目录 → 无输出不抛错', async () => {
  rmSync(homePath('cache'), { recursive: true, force: true });
  expect(await run('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: join(t.repo, 'src/a.ts') } })).toBe('');
  expect(await handleHook('claude', 'PreToolUse', { cwd: t.root, session_id: 'x', tool_name: 'Edit', tool_input: { file_path: join(t.root, 'a.ts') } })).toBe('');
  expect(await handleHook('claude', 'PreToolUse', { garbage: true } as any)).toBe('');
});

async function spawnHook(cwd: string, stdin: string, env: Record<string, string> = {}) {
  const t0 = Date.now();
  const p = Bun.spawn([process.execPath, resolve('apps/client/src/cli.ts'), 'hook', 'claude', 'PreToolUse'], {
    cwd, stdin: new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, MATRIARCH_HOME: process.env.MATRIARCH_HOME!, ...env },
  });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return { out, code, ms: Date.now() - t0 };
}

test('进程级：未绑定目录退出 0 无输出；故意 sleep 3 秒的桩在 1.5 秒内退出 0', async () => {
  const unbound = await spawnHook(t.root, JSON.stringify({ session_id: 'x', cwd: t.root, tool_name: 'Edit', tool_input: { file_path: join(t.root, 'a.ts') } }));
  expect(unbound.code).toBe(0);
  expect(unbound.out).toBe('');
  const slow = await spawnHook(t.repo, JSON.stringify({ session_id: 'x', cwd: t.repo, tool_name: 'Edit', tool_input: { file_path: join(t.repo, 'a.ts') } }), { MATRIARCH_HOOK_TEST_DELAY_MS: '3000' });
  expect(slow.code).toBe(0);
  expect(slow.out).toBe('');
  expect(slow.ms).toBeLessThan(1500);
});

test('会话状态记录前 3 条提示词（各 ≤ 500 字）与改过的仓库相对路径；session-end 上报的 missed 带上', async () => {
  const ERR = "TypeError: Cannot read properties of undefined (reading 'width')";
  seedIndex([entry('x1', { title: '宽度未定义', triggers: { files: [], errorSignatures: [ERR], keywords: [] } })]);
  const long = '长'.repeat(800);
  for (const p of ['修一下顶栏的布局', long, '第三条', '第四条不记']) await run('UserPromptSubmit', { prompt: p });
  const edit = (p: string) => run('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: p } });
  await edit(join(t.repo, 'assets/ui/TopBar.ts'));
  await edit(join(t.repo, 'assets/ui/TopBar.ts'));
  await edit(resolve(t.root, 'outside/a.ts'));
  for (let i = 0; i < 25; i++) await edit(join(t.repo, `src/f${i}.ts`));
  await run('PostToolUseFailure', { tool_name: 'Bash', tool_input: { command: 'npm test' }, error: `Exit code 1\n${ERR}` });
  await run('Stop', {});
  const reports = queued('report');
  expect(reports).toHaveLength(1);
  const missed = reports[0].body.verdict.missed;
  expect(missed.map((m: any) => m.memoryId)).toEqual(['x1']);
  expect(missed[0].task).toContain('修一下顶栏的布局');
  expect(missed[0].task).toContain('第三条');
  expect(missed[0].task).not.toContain('第四条不记');
  expect(missed[0].task).toContain('长'.repeat(500));
  expect(missed[0].task).not.toContain('长'.repeat(501));
  expect(missed[0].files[0]).toBe('assets/ui/TopBar.ts');
  expect(missed[0].files).toHaveLength(20);
  expect(new Set(missed[0].files).size).toBe(20);
  expect(missed[0].files.some((f: string) => f.includes('outside'))).toBe(false);
});
