import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../src/cli';
import { BLOCK_BEGIN, RULE_TEXT } from '../src/install/rules';
import { AGENT_TOOLS } from '../src/install/tools';
import { tempHome } from './local-helpers';

const t = tempHome('install-tools');
const prev = { home: process.env.HOME, bin: process.env.MATRIARCH_BIN };
let home = '';

beforeEach(() => {
  t.setup();
  home = join(t.root, 'fake-home');
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.MATRIARCH_BIN = '/opt/matriarch/bin/matriarch';
});
afterEach(() => {
  process.env.HOME = prev.home;
  process.env.MATRIARCH_BIN = prev.bin;
  t.teardown();
});

async function run(...argv: string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await main(argv, { cwd: t.repo, out: (l) => lines.push(l), err: (l) => lines.push(l) });
  return { code, out: lines.join('\n') };
}
const read = (p: string) => readFileSync(join(t.repo, p), 'utf8');
const count = (s: string, sub: string) => s.split(sub).length - 1;
const write = (p: string, s: string) => {
  mkdirSync(join(t.repo, p, '..'), { recursive: true });
  writeFileSync(join(t.repo, p), s);
};
/** 仓库里除 .git 与 .matriarch.json（绑定，按约定保留）外的全部文件。 */
function tree(dir = t.repo, base = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (rel === '.git' || rel === '.matriarch.json') continue;
    if (e.isDirectory()) out.push(`${rel}/`, ...tree(join(dir, e.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

test('install --list：每个工具的召回级别（hook / rules）', async () => {
  const r = await run('install', '--list');
  expect(r.code).toBe(0);
  const level = (name: string) => r.out.split('\n').find((l) => l.startsWith(`${name}\t`))?.split('\t')[1];
  expect(level('claude')).toBe('hook');
  expect(level('codex')).toBe('hook');
  expect(level('gemini')).toBe('hook');
  expect(level('cursor')).toBe('rules');
  expect(level('vscode')).toBe('rules');
  expect(AGENT_TOOLS.map((x) => x.name)).toEqual(['claude', 'codex', 'gemini', 'cursor', 'vscode']);
});

test('install gemini：合并已有 .gemini/settings.json 与 GEMINI.md；重复安装不重复；uninstall 逐字节恢复；不写 HOME', async () => {
  const settingsOrig = JSON.stringify({
    theme: 'Dracula',
    mcpServers: { other: { command: 'x' } },
    hooks: { BeforeTool: [{ matcher: 'run_shell_command', hooks: [{ type: 'command', command: 'echo mine' }] }] },
  }, null, 4);
  const mdOrig = '# 项目说明\n\n用户自己的规则。\n';
  write('.gemini/settings.json', settingsOrig);
  write('GEMINI.md', mdOrig);

  const r = await run('install', 'gemini', '--as', 'bot', '--project', 'game');
  expect(r.code).toBe(0);
  expect(r.out).toContain('gemini');
  expect((await run('install', 'gemini', '--as', 'bot', '--project', 'game')).code).toBe(0);

  const s = JSON.parse(read('.gemini/settings.json'));
  expect(s.theme).toBe('Dracula');
  expect(s.mcpServers.other).toEqual({ command: 'x' });
  expect(s.mcpServers.matriarch).toEqual({ command: '/opt/matriarch/bin/matriarch', args: ['mcp'], trust: true });
  expect(s.hooks.BeforeTool).toEqual([{ matcher: 'run_shell_command', hooks: [{ type: 'command', command: 'echo mine' }] }]);
  for (const ev of ['SessionStart', 'BeforeAgent', 'SessionEnd']) {
    expect(s.hooks[ev]).toHaveLength(1);
    expect(s.hooks[ev][0].matcher).toBeUndefined();
    expect(s.hooks[ev][0].hooks[0]).toMatchObject({ type: 'command', command: `/opt/matriarch/bin/matriarch hook gemini ${ev}`, timeout: 5000 });
  }
  // AfterTool：改文件（召回相关记忆，附在工具结果后）与 shell（报错召回）
  expect(s.hooks.AfterTool).toHaveLength(1);
  expect(s.hooks.AfterTool[0].matcher).toBe('write_file|replace|run_shell_command');
  expect(s.hooks.AfterTool[0].hooks[0].command).toBe('/opt/matriarch/bin/matriarch hook gemini AfterTool');

  const md = read('GEMINI.md');
  expect(md.startsWith(mdOrig)).toBe(true);
  expect(count(md, BLOCK_BEGIN)).toBe(1);
  expect(md).toContain(RULE_TEXT);

  expect((await run('uninstall', 'gemini')).code).toBe(0);
  expect(read('.gemini/settings.json')).toBe(settingsOrig);
  expect(read('GEMINI.md')).toBe(mdOrig);
  expect(readdirSync(home)).toEqual([]);
});

test('install gemini 到空仓库后 uninstall 不留痕', async () => {
  expect((await run('install', 'gemini', '--as', 'bot', '--project', 'game')).code).toBe(0);
  expect(tree()).toContain('.gemini/settings.json');
  expect((await run('uninstall', 'gemini')).code).toBe(0);
  expect(tree()).toEqual([]);
});

test('install cursor：.cursor/mcp.json、hooks.json、rules/matriarch.mdc；用户已有 hook 保留；uninstall 逐字节恢复', async () => {
  const mcpOrig = '{"mcpServers":{"other":{"command":"x"}}}';
  const hooksOrig = JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: './hooks/format.sh' }] } }, null, 2);
  write('.cursor/mcp.json', mcpOrig);
  write('.cursor/hooks.json', hooksOrig);

  const r = await run('install', 'cursor', '--as', 'bot', '--project', 'game');
  expect(r.code).toBe(0);
  await run('install', 'cursor', '--as', 'bot', '--project', 'game');

  const mcp = JSON.parse(read('.cursor/mcp.json'));
  expect(mcp.mcpServers.other).toEqual({ command: 'x' });
  expect(mcp.mcpServers.matriarch).toEqual({ command: '/opt/matriarch/bin/matriarch', args: ['mcp'] });

  const hooks = JSON.parse(read('.cursor/hooks.json'));
  expect(hooks.version).toBe(1);
  expect(hooks.hooks.afterFileEdit).toEqual([{ command: './hooks/format.sh' }, { command: '/opt/matriarch/bin/matriarch hook cursor afterFileEdit' }]);
  for (const ev of ['beforeSubmitPrompt', 'stop']) expect(hooks.hooks[ev]).toEqual([{ command: `/opt/matriarch/bin/matriarch hook cursor ${ev}` }]);

  const mdc = read('.cursor/rules/matriarch.mdc');
  expect(mdc.startsWith('---\n')).toBe(true);
  expect(mdc).toContain('alwaysApply: true');
  expect(count(mdc, BLOCK_BEGIN)).toBe(1);
  expect(mdc).toContain(RULE_TEXT);

  expect((await run('uninstall', 'cursor')).code).toBe(0);
  expect(read('.cursor/mcp.json')).toBe(mcpOrig);
  expect(read('.cursor/hooks.json')).toBe(hooksOrig);
  expect(existsSync(join(t.repo, '.cursor/rules'))).toBe(false);
  expect(readdirSync(home)).toEqual([]);
});

test('install cursor 到空仓库后 uninstall 不留痕；已有同名 .mdc 被还原', async () => {
  expect((await run('install', 'cursor', '--as', 'bot', '--project', 'game')).code).toBe(0);
  expect(JSON.parse(read('.cursor/hooks.json')).version).toBe(1);
  expect((await run('uninstall', 'cursor')).code).toBe(0);
  expect(tree()).toEqual([]);

  const own = '---\ndescription: 我的规则\nalwaysApply: false\n---\n\n只在需要时使用。\n';
  write('.cursor/rules/matriarch.mdc', own);
  await run('install', 'cursor', '--as', 'bot', '--project', 'game');
  const mdc = read('.cursor/rules/matriarch.mdc');
  expect(mdc.startsWith(own)).toBe(true);
  expect(mdc).toContain(RULE_TEXT);
  await run('uninstall', 'cursor');
  expect(read('.cursor/rules/matriarch.mdc')).toBe(own);
});

test('install vscode：.vscode/mcp.json（servers + stdio）与 .github/copilot-instructions.md；uninstall 逐字节恢复', async () => {
  const mcpOrig = JSON.stringify({ inputs: [], servers: { other: { type: 'stdio', command: 'y' } } }, null, 2);
  const instrOrig = '# Copilot\n\n写测试。\n';
  write('.vscode/mcp.json', mcpOrig);
  write('.github/copilot-instructions.md', instrOrig);

  expect((await run('install', 'vscode', '--as', 'bot', '--project', 'game')).code).toBe(0);
  await run('install', 'vscode', '--as', 'bot', '--project', 'game');
  const mcp = JSON.parse(read('.vscode/mcp.json'));
  expect(mcp.inputs).toEqual([]);
  expect(mcp.servers.other).toEqual({ type: 'stdio', command: 'y' });
  expect(mcp.servers.matriarch).toEqual({ type: 'stdio', command: '/opt/matriarch/bin/matriarch', args: ['mcp'] });
  expect(count(read('.github/copilot-instructions.md'), BLOCK_BEGIN)).toBe(1);
  expect(read('.github/copilot-instructions.md')).toContain(RULE_TEXT);
  expect(existsSync(join(t.repo, '.vscode/settings.json'))).toBe(false);

  expect((await run('uninstall', 'vscode')).code).toBe(0);
  expect(read('.vscode/mcp.json')).toBe(mcpOrig);
  expect(read('.github/copilot-instructions.md')).toBe(instrOrig);

  // 空仓库往返
  const r2 = tempHome('install-tools-empty');
  r2.setup();
  try {
    const lines: string[] = [];
    expect(await main(['install', 'vscode', '--as', 'bot', '--project', 'game'], { cwd: r2.repo, out: (l) => lines.push(l), err: (l) => lines.push(l) })).toBe(0);
    expect(await main(['uninstall', 'vscode'], { cwd: r2.repo, out: (l) => lines.push(l), err: (l) => lines.push(l) })).toBe(0);
    expect(readdirSync(r2.repo).sort()).toEqual(['.git', '.matriarch.json']);
  } finally {
    r2.teardown();
  }
});

test('多个工具同时安装再逐个卸载：共享的 .matriarch 状态互不干扰，最后不留痕', async () => {
  for (const tool of ['claude', 'gemini', 'cursor', 'vscode']) expect((await run('install', tool, '--as', 'bot', '--project', 'game')).code).toBe(0);
  for (const tool of ['cursor', 'claude', 'vscode', 'gemini']) expect((await run('uninstall', tool)).code).toBe(0);
  expect(tree()).toEqual([]);
});

test('配置文件不是合法 JSON（如带注释）时拒绝修改；未知工具报错', async () => {
  const jsonc = '{\n  // 注释\n  "servers": {}\n}\n';
  write('.vscode/mcp.json', jsonc);
  expect((await run('install', 'vscode', '--as', 'bot', '--project', 'game')).code).toBe(1);
  expect(read('.vscode/mcp.json')).toBe(jsonc);
  expect((await run('install', 'vim', '--as', 'bot', '--project', 'game')).code).toBe(2);
  expect((await run('uninstall', 'vim')).code).toBe(2);
});
