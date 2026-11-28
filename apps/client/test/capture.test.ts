import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { installModels } from '../../server/test/pipeline-helpers';
import type { TestServer } from '../../server/test/helpers';
import { parseScope } from '../src/capture/capture-cmd';
import { collectDiff, isSafeRef, scopeError } from '../src/capture/git';
import { writeManaged } from '../src/install/rules';
import { claudeProjectDirName, listSessions, readSessionExcerpt, EXCERPT_MAX_BYTES } from '../src/capture/sessions';
import { main } from '../src/cli';
import { serverWithAgent, tempHome } from './local-helpers';

const t = tempHome('capture');
let s: TestServer | null = null;
const prevEnv = { c: process.env.MATRIARCH_CLAUDE_SESSIONS, x: process.env.MATRIARCH_CODEX_SESSIONS };
beforeEach(() => {
  t.setup();
  process.env.MATRIARCH_CLAUDE_SESSIONS = join(t.root, 'claude-projects');
  process.env.MATRIARCH_CODEX_SESSIONS = join(t.root, 'codex-sessions');
});
afterEach(() => {
  s?.stop();
  s = null;
  process.env.MATRIARCH_CLAUDE_SESSIONS = prevEnv.c;
  process.env.MATRIARCH_CODEX_SESSIONS = prevEnv.x;
  t.teardown();
});

function git(...args: string[]): string {
  const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=dev@x.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { cwd: t.repo });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}
function initRepo() {
  rmGit();
  git('init', '-q');
  mkdirSync(join(t.repo, 'src'), { recursive: true });
  writeFileSync(join(t.repo, 'src/a.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'init');
}
function rmGit() {
  Bun.spawnSync(['rm', '-rf', join(t.repo, '.git')]);
}

test('三种 diff 范围收集正确', () => {
  initRepo();
  const c0 = git('rev-parse', 'HEAD');
  writeFileSync(join(t.repo, 'src/a.ts'), 'export const a = 2;\n');
  git('commit', '-qam', 'bump a');
  const c1 = git('rev-parse', 'HEAD');
  writeFileSync(join(t.repo, 'src/b.ts'), 'export const b = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'add b');
  const c2 = git('rev-parse', 'HEAD');
  writeFileSync(join(t.repo, 'src/a.ts'), 'export const a = 3;\n');
  writeFileSync(join(t.repo, 'src/new.ts'), 'untracked\n');

  const un = collectDiff(t.repo, { kind: 'uncommitted' });
  expect(un.diff).toContain('+export const a = 3;');
  expect(un.diff).toContain('b/src/new.ts');
  expect(un.commits).toEqual([]);

  const last = collectDiff(t.repo, { kind: 'commit' });
  expect(last.diff).toContain('+export const b = 1;');
  expect(last.diff).not.toContain('a = 2');
  expect(last.commits).toEqual([{ sha: c2, authorEmail: 'dev@x.com', message: 'add b', changedLines: 1 }]);
  expect(collectDiff(t.repo, { kind: 'commit', sha: c1 }).diff).toContain('+export const a = 2;');

  const range = collectDiff(t.repo, { kind: 'range', from: c0, to: c2 });
  expect(range.diff).toContain('+export const a = 2;');
  expect(range.diff).toContain('+export const b = 1;');
  expect(range.commits.map((c) => c.message)).toEqual(['add b', 'bump a']);
  expect(collectDiff(t.repo, { kind: 'range', from: '$(rm -rf /)', to: c2 }).diff).toBe('');
});

test('未提交 diff 不含 matriarch 安装写入的工具配置（.mcp.json、CLAUDE.md 等）与 .matriarch/ 目录', () => {
  initRepo();
  writeFileSync(join(t.repo, 'CLAUDE.md'), '# 项目说明\n');
  git('add', '.');
  git('commit', '-qm', 'docs');
  writeManaged(t.repo, '.mcp.json', '{"mcpServers":{}}\n');
  writeManaged(t.repo, 'CLAUDE.md', '# 项目说明\n\n<!-- matriarch:begin -->\n规则\n<!-- matriarch:end -->\n');
  writeManaged(t.repo, '.claude/settings.local.json', '{}\n');
  writeFileSync(join(t.repo, 'src/a.ts'), 'export const a = 42;\n');
  const un = collectDiff(t.repo, { kind: 'uncommitted' });
  expect(un.diff).toContain('+export const a = 42;');
  for (const f of ['.mcp.json', 'CLAUDE.md', '.claude/settings.local.json', '.matriarch/']) expect(un.diff).not.toContain(`b/${f}`);
});

test('以 - 开头的 git ref 被拒绝（不会被 git 当成选项）', async () => {
  initRepo();
  expect(isSafeRef('HEAD~1')).toBe(true);
  expect(isSafeRef('-x')).toBe(false);
  expect(isSafeRef('--all')).toBe(false);
  expect(scopeError({ kind: 'commit', sha: '--all' })).toContain('--all');
  expect(scopeError({ kind: 'range', from: 'HEAD', to: '-x' })).toContain('-x');
  expect(scopeError({ kind: 'range', from: 'HEAD~1', to: 'HEAD' })).toBeNull();
  expect(collectDiff(t.repo, { kind: 'commit', sha: '--all' })).toEqual({ diff: '', commits: [] });
  expect(collectDiff(t.repo, { kind: 'range', from: '-x', to: 'HEAD' })).toEqual({ diff: '', commits: [] });
  expect(typeof parseScope(['--commit', '-x'])).toBe('string');
  expect(typeof parseScope(['--range', '--all..HEAD'])).toBe('string');

  const env = { MATRIARCH_TOKEN: 'x', MATRIARCH_SERVER: 'http://127.0.0.1:9', MATRIARCH_PROJECT: 'game' };
  const prev = { ...process.env };
  Object.assign(process.env, env);
  try {
    const out: string[] = [];
    const code = await main(['submit-diff', '--base=-x', '--head', 'HEAD'], { cwd: t.repo, out: (x) => out.push(x), err: (x) => out.push(x) });
    expect(code).toBe(2);
    expect(out.join('\n')).toContain('-x');
  } finally {
    for (const k of Object.keys(env)) process.env[k] = prev[k];
  }
});

function writeClaudeSession(id: string, lines: unknown[]) {
  const dir = join(process.env.MATRIARCH_CLAUDE_SESSIONS!, claudeProjectDirName(t.repo));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n'));
}

test('提交说明保留正文（排查过程与验证通常写在正文里），不只是标题行', () => {
  initRepo();
  writeFileSync(join(t.repo, 'src/ship.ts'), 'export const free = (c: number) => c >= 9900;\n');
  git('add', '.');
  git('commit', '-qm', 'fix(shipping): 99.00 仍收运费\n\n原因：浮点累加得到 98.99999999999999。\n验证：bun test 全部通过（E_SHIPPING 用例）。');
  const { commits } = collectDiff(t.repo, { kind: 'commit' });
  expect(commits[0]!.message).toBe('fix(shipping): 99.00 仍收运费\n\n原因：浮点累加得到 98.99999999999999。\n验证：bun test 全部通过（E_SHIPPING 用例）。');
  expect(commits[0]!.changedLines).toBe(1);
});

test('Claude 会话：列出并提取摘录，剔除系统内容与思考', () => {
  writeClaudeSession('s1', [
    { type: 'permission-mode', permissionMode: 'default', sessionId: 's1' },
    { type: 'user', message: { role: 'user', content: '顶栏按钮被刘海挡住了' }, timestamp: '2026-11-28T10:00:00Z', cwd: t.repo },
    { type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'META-SHOULD-NOT-APPEAR' }] }, timestamp: '2026-11-28T10:00:01Z' },
    { type: 'user', message: { role: 'user', content: '<system-reminder>SYS-SHOULD-NOT-APPEAR</system-reminder>' }, timestamp: '2026-11-28T10:00:01Z' },
    { type: 'api-request-blob', message: { role: 'system', content: [{ type: 'text', text: 'BLOB-SHOULD-NOT-APPEAR' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'THINK-SHOULD-NOT-APPEAR' }, { type: 'text', text: '我先看看 TopBar.ts' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] }, timestamp: '2026-11-28T10:00:02Z' },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'FAIL TopBar.test.ts' }] }, timestamp: '2026-11-28T10:00:03Z' },
  ]);
  const list = listSessions(t.repo);
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ tool: 'claude', id: 's1', title: '顶栏按钮被刘海挡住了', turns: 1 });
  const ex = readSessionExcerpt(list[0]!);
  expect(ex).toContain('顶栏按钮被刘海挡住了');
  expect(ex).toContain('我先看看 TopBar.ts');
  expect(ex).toContain('npm test');
  expect(ex).toContain('FAIL TopBar.test.ts');
  for (const bad of ['META-', 'SYS-', 'BLOB-', 'THINK-']) expect(ex).not.toContain(bad);
});

test('Codex 会话：按 cwd 过滤并提取摘录，剔除开发者指令', () => {
  const dir = join(process.env.MATRIARCH_CODEX_SESSIONS!, '2026/11/28');
  mkdirSync(dir, { recursive: true });
  const rec = (type: string, payload: unknown) => JSON.stringify({ timestamp: '2026-11-28T10:00:00Z', type, payload });
  writeFileSync(join(dir, 'rollout-a.jsonl'), [
    rec('session_meta', { id: 'cx1', cwd: t.repo, base_instructions: { text: 'BASE-SHOULD-NOT-APPEAR' } }),
    rec('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'DEV-SHOULD-NOT-APPEAR' }] }),
    rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '修一下重试逻辑' }] }),
    rec('response_item', { type: 'reasoning', summary: [], encrypted_content: 'ENC' }),
    rec('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"npm test"}' }),
    rec('response_item', { type: 'function_call_output', output: 'Error: expected 3 calls' }),
    rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已修复' }] }),
  ].join('\n'));
  writeFileSync(join(dir, 'rollout-b.jsonl'), rec('session_meta', { id: 'other', cwd: '/elsewhere' }));
  const list = listSessions(t.repo).filter((x) => x.tool === 'codex');
  expect(list.map((x) => x.id)).toEqual(['cx1']);
  const ex = readSessionExcerpt(list[0]!);
  expect(ex).toContain('修一下重试逻辑');
  expect(ex).toContain('npm test');
  expect(ex).toContain('Error: expected 3 calls');
  expect(ex).toContain('已修复');
  for (const bad of ['BASE-', 'DEV-', 'ENC']) expect(ex).not.toContain(bad);
});

test('3 MB 的会话摘录在客户端先按 2 MB 上限截断（保留结尾）', () => {
  const big = 'x'.repeat(1000);
  const lines = [{ type: 'user', message: { role: 'user', content: '开头' }, timestamp: '2026-11-28T10:00:00Z' }];
  for (let i = 0; i < 3100; i++) lines.push({ type: 'user', message: { role: 'user', content: `${i} ${big}` }, timestamp: '2026-11-28T10:00:00Z' });
  lines.push({ type: 'user', message: { role: 'user', content: '最后一句' }, timestamp: '2026-11-28T10:00:00Z' });
  writeClaudeSession('big', lines);
  const ex = readSessionExcerpt(listSessions(t.repo)[0]!);
  expect(Buffer.byteLength(ex)).toBeLessThanOrEqual(EXCERPT_MAX_BYTES);
  expect(ex).toContain('最后一句');
});

test('命令行 capture：预览后选择"共享"进入待审核；验证缺失时不提供"共享"', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const models = installModels(ctx.s);
  initRepo();
  writeFileSync(join(t.repo, 'assets.ts'), 'x');
  mkdirSync(join(t.repo, 'assets/ui'), { recursive: true });
  writeFileSync(join(t.repo, 'assets/ui/TopBar.ts'), 'bar.addComponent(SafeArea);\n');
  const out: string[] = [];
  let offered: string[] = [];
  const io = {
    cwd: t.repo,
    out: (x: string) => out.push(x),
    err: (x: string) => out.push(x),
    choose: async (_q: string, options: string[]) => ((offered = options), options.includes('共享') ? '共享' : '丢弃'),
  };
  expect(await main(['capture', '--uncommitted'], io)).toBe(0);
  expect(out.join('\n')).toContain('刘海屏顶栏按钮被遮挡');
  expect(offered).toEqual(['共享', '只存为个人记忆', '丢弃']);
  expect(out.join('\n')).toContain('待批准');
  models.setGen({ ...(await import('../../server/test/pipeline-helpers')).genOutput({ verification: '未验证' }) });
  writeFileSync(join(t.repo, 'assets/ui/TopBar.ts'), 'bar.addComponent(SafeArea); // v2\n');
  await main(['capture', '--uncommitted'], io);
  expect(offered).not.toContain('共享');

  // 脚本用 --action：验证缺失时 share 被拒（退出码 2），personal 可用
  const noChoose = { cwd: t.repo, out: (x: string) => out.push(x), err: (x: string) => out.push(x), choose: async () => { throw new Error('不应询问'); } };
  expect(await main(['capture', '--uncommitted', '--action', 'share'], noChoose)).toBe(2);
  expect(out.at(-1)).toContain('验证结果缺失');
  expect(await main(['capture', '--uncommitted', '--action', 'personal'], noChoose)).toBe(0);
  expect(out.at(-1)).toContain('已存为个人记忆');
});

test('submit-diff：用环境变量档案提交 CI diff', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  installModels(ctx.s);
  await ctx.admin.put(`/projects/${ctx.projectId}/roles`, { roles: [{ memberId: ctx.humanId, role: 'maintainer' }] });
  initRepo();
  const base = git('rev-parse', 'HEAD');
  mkdirSync(join(t.repo, 'assets/ui'), { recursive: true });
  writeFileSync(join(t.repo, 'assets/ui/TopBar.ts'), 'bar.addComponent(SafeArea);\n');
  git('add', '.');
  git('commit', '-qm', 'fix topbar');
  const head = git('rev-parse', 'HEAD');
  const env = { MATRIARCH_TOKEN: ctx.binding.profile.token, MATRIARCH_SERVER: ctx.s.url, MATRIARCH_PROJECT: 'game' };
  const prev = { ...process.env };
  Object.assign(process.env, env);
  try {
    const out: string[] = [];
    const code = await main(['submit-diff', '--base', base, '--head', head], { cwd: t.repo, out: (x) => out.push(x), err: (x) => out.push(x) });
    expect(code).toBe(0);
    expect(out.join('\n')).toMatch(/待批准|已生效|跳过/);
  } finally {
    for (const k of Object.keys(env)) process.env[k] = prev[k];
  }
});
