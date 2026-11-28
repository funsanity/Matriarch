import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CheckRule, RecallEntry } from '@matriarch/shared/types';
import { insertMemory } from '../../server/src/memories/store';
import { newMemory, type TestServer } from '../../server/test/helpers';
import { scanRules, rulesFromIndex, HOOK_RULE_BUDGET_MS } from '../src/check/rules';
import { main } from '../src/cli';
import { homePath } from '../src/config/home';
import { saveProfile } from '../src/config/profiles';
import { writeBinding } from '../src/config/binding';
import { handleHook } from '../src/hooks/entry';
import { RecallIndex } from '../src/local/recall-index';
import { serverWithAgent, tempHome } from './local-helpers';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { reviewMemories } from '../../server/src/curator/review';
import { createRun } from '../../server/src/curator/runs';
import { patchSettings } from '../../server/src/settings/store';
import { assess, installCurator } from '../../server/test/curator-helpers';
import { createMcpServer } from '../src/mcp/server';

const t = tempHome('rules');
let s: TestServer | null = null;
beforeEach(() => t.setup());
afterEach(() => {
  s?.stop();
  s = null;
  t.teardown();
});

const RULE: CheckRule = { kind: 'regex', pattern: '\\.toFixed\\(2\\)', files: ['src/**/*.ts'], message: '金额不要用 toFixed(2)，用整数分' };
const SLOW: CheckRule = { kind: 'regex', pattern: '.*.*.*.*x', files: ['src/**/*.ts'], message: '慢规则' };

function entry(id: string, rule: CheckRule | null, o: Partial<RecallEntry> = {}): RecallEntry {
  return {
    id, projectId: 'p1', version: 1, title: `标题${id}`, summary: `摘要${id}`, typeId: 't', appliesTo: [], likes: 0, quality: 0,
    triggers: { files: [], errorSignatures: [], keywords: [] }, checkRule: rule, ...o,
  };
}

function write(rel: string, text: string | Uint8Array) {
  const p = join(t.repo, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
}

function seedIndex(entries: RecallEntry[]) {
  const idx = RecallIndex.load('game');
  idx.projectId = 'p1';
  idx.apply({ upserts: entries, removed: [] });
  idx.save();
}

function offlineBinding() {
  saveProfile({ name: 'bot', server: 'http://127.0.0.1:9', kind: 'agent', memberId: 'agent-1', token: 'tok' });
  writeBinding(t.repo, { project: 'game', profile: 'bot' });
}

function queued(kind: string): any[] {
  const dir = homePath('queue');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8'))).filter((x) => x.kind === kind);
}

const PAY = 'export function total(a: number) {\n  return a.toFixed(2);\n}\n';

test('scanRules：只扫 glob 范围内、≤ 512 KB 的文本文件，返回 文件:行 与摘录', async () => {
  write('src/pay.ts', PAY);
  write('lib/pay.js', PAY);
  write('src/big.ts', `${'// filler\n'.repeat(60_000)}x.toFixed(2)\n`);
  write('src/bin.ts', new Uint8Array([120, 46, 116, 111, 70, 105, 120, 101, 100, 40, 50, 41, 0, 1, 2]));
  write('node_modules/dep/src/a.ts', PAY);
  const r = await scanRules(t.repo, [{ memoryId: 'm1', title: '金额', rule: RULE }], { budgetMs: 2000 });
  expect(r.complete).toBe(true);
  expect(r.hits).toEqual([{ memoryId: 'm1', file: 'src/pay.ts', line: 2, excerpt: 'return a.toFixed(2);', title: '金额', message: RULE.message }]);
  const only = await scanRules(t.repo, [{ memoryId: 'm1', title: '金额', rule: RULE }], { files: ['lib/pay.js', 'src/big.ts'], budgetMs: 2000 });
  expect(only.hits).toEqual([]);
});

test('scanRules：不合格的规则（嵌套量词、匹配所有文件）不执行；失控规则在时间预算内返回', async () => {
  write('src/a.ts', `${'a'.repeat(3000)}\n`.repeat(20));
  const bad = [
    { memoryId: 'b1', title: 'x', rule: { ...RULE, pattern: '(a+)+$' } },
    { memoryId: 'b2', title: 'x', rule: { ...RULE, pattern: 'a', files: ['**/*'] } },
  ];
  expect((await scanRules(t.repo, bad, { budgetMs: 2000 })).hits).toEqual([]);
  const t0 = performance.now();
  const r = await scanRules(t.repo, [{ memoryId: 's1', title: '慢', rule: SLOW }], { budgetMs: 200 });
  expect(performance.now() - t0).toBeLessThan(700);
  expect(r.complete).toBe(false);
});

test('索引带规则：rulesFromIndex 只取有规则的条目', () => {
  offlineBinding();
  seedIndex([entry('m1', RULE), entry('m2', null)]);
  expect(rulesFromIndex(RecallIndex.load('game')).map((r) => r.memoryId)).toEqual(['m1']);
});

const hook = (event: string, input: Record<string, unknown>, tool: 'claude' | 'codex' = 'claude') =>
  handleHook(tool, event, { session_id: 'S1', cwd: t.repo, hook_event_name: event, ...input });
const ctxOf = (out: string) => (out ? JSON.parse(out).hookSpecificOutput?.additionalContext ?? '' : '');

test('PostToolUse（Edit / Write）：刚改的文件命中规则 → 注入护栏文本并上报 pit-recurred；同会话不重复注入，24 小时内不重复上报', async () => {
  offlineBinding();
  seedIndex([entry('m1', RULE, { title: '金额用整数分' })]);
  write('src/pay.ts', PAY);
  const out = await hook('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: join(t.repo, 'src/pay.ts') }, tool_response: {} });
  expect(JSON.parse(out).hookSpecificOutput.hookEventName).toBe('PostToolUse');
  const ctx = ctxOf(out);
  expect(ctx).toContain('这段写法正是《金额用整数分》里的坑：金额不要用 toFixed(2)，用整数分');
  expect(ctx).toContain('src/pay.ts:2');
  expect(ctx).toContain('get_memory m1');
  const q = queued('event');
  expect(q).toHaveLength(1);
  expect(q[0].body).toMatchObject({ type: 'pit-recurred', memoryId: 'm1', payload: { file: 'src/pay.ts', line: 2 } });
  expect(await hook('PostToolUse', { tool_name: 'Write', tool_input: { file_path: join(t.repo, 'src/pay.ts') }, tool_response: {} })).toBe('');
  // 新会话仍提醒，但 24 小时内同记忆 + 文件不再上报
  const again = await hook('PostToolUse', { session_id: 'S2', tool_name: 'Edit', tool_input: { file_path: join(t.repo, 'src/pay.ts') }, tool_response: {} });
  expect(ctxOf(again)).toContain('金额用整数分');
  expect(queued('event')).toHaveLength(1);
  // 未命中的文件无输出
  write('src/ok.ts', 'export const x = 1;\n');
  expect(await hook('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: join(t.repo, 'src/ok.ts') }, tool_response: {} })).toBe('');
});

test('Codex apply_patch 的 PostToolUse 同样检出', async () => {
  offlineBinding();
  seedIndex([entry('m1', RULE, { title: '金额用整数分' })]);
  write('src/pay.ts', PAY);
  const patch = '*** Begin Patch\n*** Update File: src/pay.ts\n@@\n-  return a;\n+  return a.toFixed(2);\n*** End Patch';
  const out = await hook('PostToolUse', { tool_name: 'apply_patch', tool_input: { input: patch }, tool_response: {} }, 'codex');
  expect(ctxOf(out)).toContain('金额用整数分');
});

test('CRLF / CR 换行的文件行号正确', async () => {
  write('src/crlf.ts', 'a\r\nb\r\nreturn x.toFixed(2);\r\n');
  write('src/cr.ts', 'a\rreturn y.toFixed(2);\r');
  const r = await scanRules(t.repo, [{ memoryId: 'm1', title: '金额', rule: RULE }], { budgetMs: 2000 });
  expect(r.hits.map((h) => `${h.file}:${h.line}:${h.excerpt}`)).toEqual(['src/cr.ts:2:return y.toFixed(2);', 'src/crlf.ts:3:return x.toFixed(2);']);
});

test('Gemini AfterTool 写文件后注入护栏；Cursor afterFileEdit 不能注入，只上报', async () => {
  offlineBinding();
  seedIndex([entry('m1', RULE, { title: '金额用整数分' })]);
  write('src/pay.ts', PAY);
  write('src/pay2.ts', PAY);
  const g = await handleHook('gemini', 'AfterTool', { session_id: 'G1', cwd: t.repo, hook_event_name: 'AfterTool', tool_name: 'write_file', tool_input: { file_path: join(t.repo, 'src/pay.ts') } });
  expect(ctxOf(g)).toContain('这段写法正是《金额用整数分》里的坑');
  const c = await handleHook('cursor', 'afterFileEdit', { conversation_id: 'C1', workspace_roots: [t.repo], hook_event_name: 'afterFileEdit', file_path: join(t.repo, 'src/pay2.ts'), edits: [] });
  expect(c).toBe('');
  expect(queued('event').map((q) => q.body.payload.file).sort()).toEqual(['src/pay.ts', 'src/pay2.ts']);
});

test('hook 里的规则检查有 300 毫秒预算：失控规则超时跳过、记本地日志，hook 照常返回', async () => {
  offlineBinding();
  seedIndex([entry('s1', SLOW)]);
  write('src/a.ts', `${'a'.repeat(3000)}\n`.repeat(50));
  const t0 = performance.now();
  const out = await hook('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: join(t.repo, 'src/a.ts') }, tool_response: {} });
  expect(performance.now() - t0).toBeLessThan(HOOK_RULE_BUDGET_MS + 500);
  expect(out).toBe('');
  expect(readFileSync(homePath('logs', 'rules.log'), 'utf8')).toContain('超时');
});

test('matriarch check --ci --rules <文件>：不需要登录；有命中退出码 1 并输出 文件:行 规则信息（记忆 id）', async () => {
  write('src/pay.ts', PAY);
  const file = join(t.root, 'rules.json');
  writeFileSync(file, JSON.stringify({ version: 1, project: 'game', rules: [{ memoryId: 'm1', title: '金额用整数分', rule: RULE }] }));
  const out: string[] = [];
  const io = { cwd: t.repo, out: (x: string) => out.push(x), err: (x: string) => out.push(x) };
  expect(await main(['check', '--ci', '--rules', file], io)).toBe(1);
  expect(out.join('\n')).toContain('src/pay.ts:2 金额不要用 toFixed(2)，用整数分（记忆 m1）');
  write('src/pay.ts', 'export const ok = 1;\n');
  out.length = 0;
  expect(await main(['check', '--ci', '--rules', file], io)).toBe(0);
  expect(await main(['check', '--ci', '--rules', join(t.root, 'missing.json')], io)).toBe(2);
});

test('matriarch rules export 写出规则文件，check --rules 可直接使用', async () => {
  offlineBinding();
  seedIndex([entry('m1', RULE, { title: '金额用整数分' }), entry('m2', null)]);
  write('src/pay.ts', PAY);
  const out: string[] = [];
  const io = { cwd: t.repo, out: (x: string) => out.push(x), err: (x: string) => out.push(x) };
  expect(await main(['rules', 'export'], io)).toBe(0);
  const exported = JSON.parse(readFileSync(join(t.repo, '.matriarch/rules.json'), 'utf8'));
  expect(exported.rules).toEqual([{ memoryId: 'm1', title: '金额用整数分', rule: RULE }]);
  expect(await main(['rules', 'export', '--out', join(t.root, 'r.json')], io)).toBe(0);
  expect(existsSync(join(t.root, 'r.json'))).toBe(true);
  expect(await main(['check', '--ci', '--rules', join(t.repo, '.matriarch/rules.json')], io)).toBe(1);
});

test('matriarch check（已登录）检出后上报，服务端排队"坑复发"复审', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const m = insertMemory(ctx.s.db, { ...newMemory(ctx.s, ctx.projectId, { title: '金额用整数分' }), status: 'active', checkRule: RULE }, { kind: 'system-ai', role: 'reviewer' });
  write('src/pay.ts', PAY);
  const out: string[] = [];
  const io = { cwd: t.repo, out: (x: string) => out.push(x), err: (x: string) => out.push(x) };
  expect(await main(['check'], io)).toBe(0);
  expect(out.join('\n')).toContain(`src/pay.ts:2`);
  const run = ctx.s.db.query("select * from review_runs where kind = 'trigger' and memory_id = ?").get(m.id) as any;
  expect(JSON.parse(run.scope).reason).toBe('坑复发：src/pay.ts:2');
  expect(queued('event')).toHaveLength(0);
});

// ---- Task 6：误报与复审 ----

async function mcp(binding: any) {
  const server = await createMcpServer(binding, { timeoutMs: 2000, sessionKey: 'sess-test', tool: 'claude-code' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(a), c.connect(b)]);
  return c;
}

test('MCP report_rule_false_positive：服务端命中标为误报，本机同一位置不再提示、不再上报', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const m = insertMemory(ctx.s.db, { ...newMemory(ctx.s, ctx.projectId, { title: '金额用整数分' }), status: 'active', checkRule: RULE }, { kind: 'system-ai', role: 'reviewer' });
  write('src/pay.ts', PAY);
  const io = { cwd: t.repo, out: () => {}, err: () => {} };
  expect(await main(['check', '--ci'], io)).toBe(1);
  const c = await mcp(ctx.binding);
  const r = await c.callTool({ name: 'report_rule_false_positive', arguments: { id: m.id, file: join(t.repo, 'src/pay.ts'), line: 2 } });
  expect((r.content as any[])[0].text).toContain('已标为误报');
  await c.close();
  const hit = ctx.s.db.query('select * from rule_hits where memory_id = ?').get(m.id) as any;
  expect(hit.false_positive).toBe(1);
  const out: string[] = [];
  expect(await main(['check', '--ci'], { ...io, out: (x: string) => out.push(x) })).toBe(0);
  expect(out.join('\n')).toContain('未发现');
  // hook 也不再提示
  const guard = await hook('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: join(t.repo, 'src/pay.ts') }, tool_response: {} });
  expect(guard).toBe('');
});

test('整理 AI 用 update 去掉规则后，同步到员工端不再检出', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const m = insertMemory(ctx.s.db, { ...newMemory(ctx.s, ctx.projectId, { title: '金额用整数分' }), status: 'active', checkRule: RULE }, { kind: 'system-ai', role: 'reviewer' });
  write('src/pay.ts', PAY);
  const io = { cwd: t.repo, out: () => {}, err: () => {} };
  expect(await main(['check', '--ci'], io)).toBe(1);
  patchSettings(ctx.s.db, { executionMode: 'direct' });
  installCurator(ctx.s, (ids) => ({ assessments: assess(ids), suggestions: [{ kind: 'update', ids: [m.id], reason: '规则误报多', content: { checkRule: null } }] }));
  await reviewMemories(ctx.s.deps, [m.id], createRun(ctx.s.db, 'manual', { reason: 'test' }, null, 1, new Date()));
  const out: string[] = [];
  expect(await main(['check', '--ci'], { ...io, out: (x: string) => out.push(x) })).toBe(0);
  expect(out.join('\n')).toContain('没有检查规则');
  expect(rulesFromIndex(RecallIndex.load('game'))).toEqual([]);
});
