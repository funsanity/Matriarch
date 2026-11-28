import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../src/cli';
import { RULE_TEXT, BLOCK_BEGIN, BLOCK_END } from '../src/install/rules';
import { tempHome } from './local-helpers';

const t = tempHome('install');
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

test('install claude 合并已有 .mcp.json 与 CLAUDE.md，写 hook 与绑定；重复安装不重复；uninstall 逐字节恢复；不写 HOME', async () => {
  const mcpOrig = '{\n    "mcpServers": {\n        "other": { "command": "x" }\n    }\n}\n';
  const mdOrig = '# 我的项目\n\n用户自己的规则。';
  writeFileSync(join(t.repo, '.mcp.json'), mcpOrig);
  writeFileSync(join(t.repo, 'CLAUDE.md'), mdOrig);

  expect((await run('install', 'claude', '--as', 'bot', '--project', 'game')).code).toBe(0);
  expect((await run('install', 'claude', '--as', 'bot', '--project', 'game')).code).toBe(0);

  const mcp = JSON.parse(read('.mcp.json'));
  expect(mcp.mcpServers.other).toEqual({ command: 'x' });
  expect(mcp.mcpServers.matriarch).toEqual({ command: '/opt/matriarch/bin/matriarch', args: ['mcp'] });

  const settings = JSON.parse(read('.claude/settings.json'));
  const pre = settings.hooks.PreToolUse;
  expect(pre).toHaveLength(1);
  expect(pre[0].matcher).toBe('Edit|Write|MultiEdit|NotebookEdit');
  expect(pre[0].hooks[0].command).toBe('/opt/matriarch/bin/matriarch hook claude PreToolUse');
  expect(settings.hooks.PostToolUse[0].matcher).toBe('Bash|Edit|Write|MultiEdit|NotebookEdit');
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PostToolUseFailure', 'Stop', 'SessionEnd']) {
    expect(settings.hooks[ev]).toHaveLength(1);
    expect(settings.hooks[ev][0].hooks[0].command).toContain(`hook claude ${ev}`);
  }

  const md = read('CLAUDE.md');
  expect(md.startsWith(mdOrig)).toBe(true);
  expect(count(md, BLOCK_BEGIN)).toBe(1);
  expect(md).toContain(RULE_TEXT);
  expect(JSON.parse(read('.matriarch.json'))).toEqual({ project: 'game', profile: 'bot' });

  expect((await run('uninstall', 'claude')).code).toBe(0);
  expect(read('.mcp.json')).toBe(mcpOrig);
  expect(read('CLAUDE.md')).toBe(mdOrig);
  expect(existsSync(join(t.repo, '.claude/settings.json'))).toBe(false);
  expect(existsSync(join(t.repo, '.claude'))).toBe(false);
  expect(readdirSync(home)).toEqual([]);
});

test('已有 .claude/settings.json 的用户 hook 与权限保留，卸载后恢复', async () => {
  mkdirSync(join(t.repo, '.claude'));
  const orig = JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] } }, null, 2);
  writeFileSync(join(t.repo, '.claude/settings.json'), orig);
  await run('install', 'claude', '--as', 'bot', '--project', 'game');
  const s = JSON.parse(read('.claude/settings.json'));
  expect(s.permissions.allow).toEqual(['Bash(ls)']);
  expect(s.hooks.PreToolUse).toHaveLength(2);
  expect(s.hooks.PreToolUse[0].hooks[0].command).toBe('echo mine');
  await run('uninstall', 'claude');
  expect(read('.claude/settings.json')).toBe(orig);
});

test('重复安装时只替换块内内容（块被改过也会更新），块外内容不动', async () => {
  writeFileSync(join(t.repo, 'CLAUDE.md'), `前言\n\n${BLOCK_BEGIN}\n旧内容\n${BLOCK_END}\n\n后记\n`);
  await run('install', 'claude', '--as', 'bot', '--project', 'game');
  const md = read('CLAUDE.md');
  expect(md).toBe(`前言\n\n${BLOCK_BEGIN}\n${RULE_TEXT}\n${BLOCK_END}\n\n后记\n`);
});

test('install codex：项目级 .codex/config.toml、单次参数文件与 AGENTS.md；uninstall 逐字节恢复', async () => {
  mkdirSync(join(t.repo, '.codex'));
  const tomlOrig = 'model = "gpt-x"\n\n[mcp_servers.other]\ncommand = "y"\n';
  const agentsOrig = '# Agents\n\n请遵守团队约定。\n';
  writeFileSync(join(t.repo, '.codex/config.toml'), tomlOrig);
  writeFileSync(join(t.repo, 'AGENTS.md'), agentsOrig);

  const r = await run('install', 'codex', '--as', 'bot', '--project', 'game');
  expect(r.code).toBe(0);
  expect(r.out).toContain('信任');
  await run('install', 'codex', '--as', 'bot', '--project', 'game');

  const toml = read('.codex/config.toml');
  expect(toml.startsWith(tomlOrig)).toBe(true);
  expect(count(toml, '[mcp_servers.matriarch]')).toBe(1);
  expect(toml).toContain('args = ["mcp"]');
  expect(toml).toContain('hook codex PreToolUse');
  const parsed = Bun.TOML.parse(toml) as any;
  expect(parsed.model).toBe('gpt-x');
  expect(parsed.mcp_servers.other.command).toBe('y');
  // 无交互 codex exec 的审批策略为 never：不预先批准，Agent 调不了 capture_memory / feedback_memory（T31 实测）
  expect(parsed.mcp_servers.matriarch).toEqual({ command: '/opt/matriarch/bin/matriarch', args: ['mcp'], default_tools_approval_mode: 'approve' });
  expect(parsed.hooks.PreToolUse[0].matcher).toBe('apply_patch|Edit|Write');
  expect(parsed.hooks.PreToolUse[0].hooks[0].command).toBe('/opt/matriarch/bin/matriarch hook codex PreToolUse');
  const flags = read('.matriarch/codex-flags.txt');
  expect(flags).toContain('--dangerously-bypass-hook-trust');
  expect(flags).toContain('mcp_servers.matriarch.command=');
  expect(flags).toContain('mcp_servers.matriarch.default_tools_approval_mode="approve"');
  expect(flags).toContain('hook codex SessionStart');
  expect(count(read('AGENTS.md'), BLOCK_BEGIN)).toBe(1);
  expect(read('AGENTS.md')).toContain(RULE_TEXT);

  expect((await run('uninstall', 'codex')).code).toBe(0);
  expect(read('.codex/config.toml')).toBe(tomlOrig);
  expect(read('AGENTS.md')).toBe(agentsOrig);
  expect(existsSync(join(t.repo, '.matriarch/codex-flags.txt'))).toBe(false);
  expect(readdirSync(home)).toEqual([]);
});

test('卸载时用户在安装后另改过文件：只移除我们的条目，保留用户改动', async () => {
  writeFileSync(join(t.repo, 'CLAUDE.md'), '原文\n');
  await run('install', 'claude', '--as', 'bot', '--project', 'game');
  writeFileSync(join(t.repo, 'CLAUDE.md'), read('CLAUDE.md') + '\n新增一行\n');
  const mcp = JSON.parse(read('.mcp.json'));
  mcp.mcpServers.extra = { command: 'z' };
  writeFileSync(join(t.repo, '.mcp.json'), JSON.stringify(mcp));
  await run('uninstall', 'claude');
  expect(read('CLAUDE.md')).toContain('原文');
  expect(read('CLAUDE.md')).toContain('新增一行');
  expect(read('CLAUDE.md')).not.toContain(BLOCK_BEGIN);
  expect(JSON.parse(read('.mcp.json')).mcpServers).toEqual({ extra: { command: 'z' } });
});

test('没有绑定也没给 --project 时报错；未知工具报错', async () => {
  expect((await run('install', 'claude')).code).not.toBe(0);
  expect((await run('install', 'vim', '--as', 'bot', '--project', 'game')).code).toBe(2);
});

test('规则块为设计 §14.6 原文', () => {
  expect(RULE_TEXT).toBe('开始任务前，先用 `list_favorites` 看收藏，再用 `search_memory` 查相关记忆；只对相关条目调用 `get_memory`；用过的记忆用 `feedback_memory` 反馈；踩坑并解决、且已验证后，用 `capture_memory` 记录（附试错过程、报错原文与验证结果）。');
});
