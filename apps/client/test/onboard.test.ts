import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { VERSION } from '@matriarch/shared/version';
import { api, startTestServer, type TestServer } from '../../server/test/helpers';
import { Api } from '../src/api/client';
import { main, type CliIo } from '../src/cli';
import { getProfile, loadProfiles, saveProfile } from '../src/config/profiles';
import { handleHook } from '../src/hooks/entry';
import { isPaused, readInstalls } from '../src/onboard/state';
import type { Sys } from '../src/onboard/sys';
import { tempHome } from './local-helpers';

const t = tempHome('onboard');
const prev = { home: process.env.HOME, bin: process.env.MATRIARCH_BIN, pw: process.env.MATRIARCH_PASSWORD };
let s: TestServer | null = null;
let fakeHome = '';
let pathDir = '';
let sys: Partial<Sys> & { env: Record<string, string | undefined> };
let spawned: string[][] = [];

beforeEach(() => {
  t.setup();
  fakeHome = join(t.root, 'fake-home');
  pathDir = join(t.root, 'path-bin');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(pathDir, { recursive: true });
  process.env.HOME = fakeHome;
  process.env.MATRIARCH_BIN = '/opt/matriarch/bin/matriarch';
  delete process.env.MATRIARCH_PASSWORD;
  spawned = [];
  sys = {
    env: { ...process.env, HOME: fakeHome, SHELL: '/bin/zsh', PATH: pathDir },
    platform: 'darwin',
    hostname: 'laptop',
    run: (argv) => {
      spawned.push(argv);
      return { code: 0, stdout: '', stderr: '' };
    },
    spawnDetached: (argv) => void spawned.push(argv),
  };
});
afterEach(() => {
  s?.stop();
  s = null;
  process.env.HOME = prev.home;
  process.env.MATRIARCH_BIN = prev.bin;
  if (prev.pw === undefined) delete process.env.MATRIARCH_PASSWORD;
  else process.env.MATRIARCH_PASSWORD = prev.pw;
  t.teardown();
});

interface RunOpts { cwd?: string; choose?: CliIo['choose']; confirm?: CliIo['confirm']; ask?: CliIo['ask']; password?: string; interactive?: boolean }
async function run(argv: string[], o: RunOpts = {}): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await main(argv, {
    cwd: o.cwd ?? t.repo,
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
    readSecret: async () => o.password ?? 'pass-a',
    ...(o.choose ? { choose: o.choose } : {}),
    confirm: o.confirm ?? (async () => false),
    ...(o.ask ? { ask: o.ask } : {}),
    interactive: o.interactive ?? false,
    sys,
  });
  return { code, out: lines.join('\n') };
}

/** PATH 目录里放一个假的可执行文件（工具检测与体检用）。 */
function fakeTool(name: string): void {
  const p = join(pathDir, name);
  writeFileSync(p, '#!/bin/sh\nexit 0\n');
  chmodSync(p, 0o755);
}

/** 测试服务端：人类 alice（自动带默认 Agent）、项目 game；返回 ids。 */
async function team(extraProjects: string[] = []) {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const humanId = (await admin.post('/members', { name: 'alice', kind: 'human', password: 'pass-a' })).body.member.id as string;
  const agentId = (await admin.get('/members')).body.members.find((m: any) => m.ownerId === humanId).id as string;
  const projects: Record<string, string> = {};
  for (const code of ['game', ...extraProjects]) {
    projects[code] = (await admin.post('/projects', { code, name: code })).body.project.id;
    await admin.put(`/projects/${projects[code]}/roles`, { roles: [{ memberId: humanId, role: 'member' }] });
  }
  return { admin, humanId, agentId, projects, url: s.url };
}

function fakeDownload(): string {
  const dir = join(t.root, 'download');
  mkdirSync(dir, { recursive: true });
  const p = join(dir, 'matriarch-darwin-arm64');
  writeFileSync(p, '#!/bin/sh\necho fake-matriarch\n');
  return p;
}

const home = () => process.env.MATRIARCH_HOME!;

test('version / --version；帮助包含新命令', async () => {
  expect((await run(['version'])).out).toBe(`matriarch ${VERSION}`);
  expect((await run(['--version'])).out).toBe(`matriarch ${VERSION}`);
  const help = (await run(['help'])).out;
  for (const c of ['self-install', 'setup', 'doctor', 'pause', 'resume', 'self-uninstall', 'version']) expect(help).toContain(c);
});

test('self-install：复制到 <home>/bin、写 PATH 块、登录、签发 Agent 令牌；重复运行幂等、保留有效令牌', async () => {
  const { agentId, humanId, url } = await team();
  sys.execPath = fakeDownload();
  const r = await run(['self-install', '--server', `${url}/`, '--name', 'alice']);
  expect(r.code).toBe(0);
  const target = join(home(), 'bin', 'matriarch');
  expect(readFileSync(target, 'utf8')).toContain('fake-matriarch');
  expect(statSync(target).mode & 0o777).toBe(0o755);
  const zshrc = readFileSync(join(fakeHome, '.zshrc'), 'utf8');
  expect(zshrc).toContain(`export PATH="${join(home(), 'bin')}:$PATH"`);
  expect(r.out).toContain('新开一个终端后可直接使用 matriarch');
  expect(r.out).toContain(target);
  expect(r.out).toContain('cd 你的仓库 && matriarch install');

  const me = getProfile('me')!;
  expect(me).toMatchObject({ kind: 'human', memberId: humanId, server: url });
  const agent = getProfile('agent')!;
  expect(agent).toMatchObject({ kind: 'agent', memberId: agentId, server: url, tokenLabel: 'matriarch@laptop' });
  expect(agent.tokenId).toBeTruthy();
  expect((await new Api(agent).get('/me')).member.id).toBe(agentId);

  const again = await run(['self-install', '--server', url, '--name', 'alice']);
  expect(again.code).toBe(0);
  expect(readFileSync(join(fakeHome, '.zshrc'), 'utf8').split('# matriarch:begin').length - 1).toBe(1);
  expect(getProfile('agent')!.token).toBe(agent.token);
  expect(again.out).toContain('沿用');
});

test('self-install 从 bun 源码运行时跳过复制；--no-path 不改 rc；缺 --server 报错', async () => {
  const { url } = await team();
  sys.execPath = process.execPath;
  const r = await run(['self-install', '--server', url, '--name', 'alice', '--no-path']);
  expect(r.code).toBe(0);
  expect(r.out).toContain('跳过复制');
  expect(existsSync(join(home(), 'bin'))).toBe(false);
  expect(existsSync(join(fakeHome, '.zshrc'))).toBe(false);
  expect((await run(['self-install'])).code).toBe(2);
});

test('self-install 登录失败 → 退出码 1 且中文说明', async () => {
  const { url } = await team();
  sys.execPath = fakeDownload();
  const r = await run(['self-install', '--server', url, '--name', 'alice'], { password: 'wrong' });
  expect(r.code).toBe(1);
  expect(r.out).toContain('登录失败');
});

test('setup：没有 --name 时交互询问；非交互则报错', async () => {
  const { url } = await team();
  expect((await run(['setup', '--server', url])).code).not.toBe(0);
  const r = await run(['setup', '--server', url], { interactive: true, ask: async () => 'alice' });
  expect(r.code).toBe(0);
  expect(getProfile('agent')?.kind).toBe('agent');
});

test('setup：保存的 agent 令牌失效 → 重新签发；名下没有可用 Agent → 说明需要管理员创建', async () => {
  const { url, agentId, admin } = await team();
  saveProfile({ name: 'agent', server: url, kind: 'agent', memberId: agentId, token: 'revoked-token' });
  expect((await run(['setup', '--server', url, '--name', 'alice'])).code).toBe(0);
  const agent = getProfile('agent')!;
  expect(agent.token).not.toBe('revoked-token');
  expect((await new Api(agent).get('/me')).member.id).toBe(agentId);

  await admin.patch(`/members/${agentId}`, { disabled: true });
  saveProfile({ ...agent, token: 'x' });
  const r = await run(['setup', '--server', url, '--name', 'alice']);
  expect(r.code).toBe(1);
  expect(r.out).toContain('管理员');
});

test('doctor：逐项 ✓/⚠/✗，没有 ✗ 返回 0；未配置时 ✗ 返回 1', async () => {
  const bare = await run(['doctor']);
  expect(bare.code).toBe(1);
  expect(bare.out).toContain('✗');
  expect(bare.out).toContain('matriarch setup');

  const { url } = await team();
  sys.execPath = fakeDownload();
  await run(['self-install', '--server', url, '--name', 'alice']);
  fakeTool('git');
  fakeTool('claude');
  const r = await run(['doctor']);
  expect(r.code).toBe(0);
  expect(r.out).toContain('✓');
  expect(r.out).toContain('claude');
  // 服务端提供 /install-info：版本一致
  expect(r.out).toMatch(/✓ 服务端版本：.*一致/);
  // 已安装、已写入 shell 配置但当前终端还没生效：不算提醒，只说明新开终端即可
  expect(r.out).toMatch(/✓ PATH：已加入.*新开一个终端/);
  expect(r.out).not.toMatch(/⚠ PATH/);
});

test('doctor：服务端版本与员工端不一致 → ⚠ 并给出重装命令；一致 → ✓', async () => {
  const { url } = await team();
  await run(['setup', '--server', url, '--name', 'alice']);
  const agent = getProfile('agent')!;
  let version = '0.0.1';
  const stub = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const u = new URL(req.url);
      if (u.pathname === '/api/v1/install-info') return Response.json({ version });
      return fetch(`${url}${u.pathname}${u.search}`, { method: req.method, headers: req.headers, body: req.body });
    },
  });
  try {
    const stubUrl = `http://localhost:${stub.port}`;
    saveProfile({ ...agent, server: stubUrl });
    saveProfile({ ...getProfile('me')!, server: stubUrl });
    const r = await run(['doctor']);
    expect(r.out).toMatch(/⚠.*0\.0\.1/);
    expect(r.out).toContain(`curl -fsSL "${stubUrl}/install.sh" | sh`);
    version = VERSION;
    expect((await run(['doctor'])).out).toMatch(new RegExp(`✓.*${VERSION.replace(/\./g, '\\.')}`));
  } finally {
    stub.stop(true);
  }
});

test('install 不带参数：接入检测到的工具（不含 vscode），用 agent 档案与唯一的非公共项目；登记安装记录', async () => {
  const { url } = await team();
  await run(['setup', '--server', url, '--name', 'alice']);
  fakeTool('claude');
  fakeTool('codex');
  fakeTool('code');
  const r = await run(['install']);
  expect(r.code).toBe(0);
  expect(r.out).toContain('claude');
  expect(r.out).toContain('codex');
  expect(JSON.parse(readFileSync(join(t.repo, '.matriarch.json'), 'utf8'))).toEqual({ project: 'game', profile: 'agent' });
  expect(existsSync(join(t.repo, '.mcp.json'))).toBe(true);
  expect(existsSync(join(t.repo, '.codex/config.toml'))).toBe(true);
  expect(existsSync(join(t.repo, '.vscode/mcp.json'))).toBe(false);
  expect(readInstalls().map((x) => `${x.repoRoot}|${x.tool}`).sort()).toEqual([`${t.repo}|claude`, `${t.repo}|codex`]);
  expect((await run(['uninstall', 'codex'])).code).toBe(0);
  expect(readInstalls().map((x) => x.tool)).toEqual(['claude']);
});

test('install 未检测到工具 → 报错并提示显式指定', async () => {
  const { url } = await team();
  await run(['setup', '--server', url, '--name', 'alice']);
  const r = await run(['install']);
  expect(r.code).not.toBe(0);
  expect(r.out).toContain('matriarch install claude');
});

test('install 自动选项目：多个项目时交互选择；非交互报错列出代码；只有公共知识库时用 public', async () => {
  const { url } = await team(['web']);
  await run(['setup', '--server', url, '--name', 'alice']);
  fakeTool('claude');
  const nonInteractive = await run(['install']);
  expect(nonInteractive.code).toBe(2);
  expect(nonInteractive.out).toContain('game');
  expect(nonInteractive.out).toContain('web');
  expect(nonInteractive.out).not.toMatch(/\bpublic\b/);
  let offered: string[] = [];
  const r = await run(['install'], { choose: async (_q, options) => { offered = options; return options.find((o) => o.startsWith('web'))!; } });
  expect(r.code).toBe(0);
  expect(offered.length).toBe(2);
  expect(JSON.parse(readFileSync(join(t.repo, '.matriarch.json'), 'utf8')).project).toBe('web');
});

test('install 只有公共知识库时使用 public；显式参数照旧', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  await admin.post('/members', { name: 'alice', kind: 'human', password: 'pass-a' });
  await run(['setup', '--server', s.url, '--name', 'alice']);
  fakeTool('gemini');
  const r = await run(['install']);
  expect(r.code).toBe(0);
  expect(JSON.parse(readFileSync(join(t.repo, '.matriarch.json'), 'utf8'))).toEqual({ project: 'public', profile: 'agent' });
  expect((await run(['install', 'cursor', '--as', 'bot', '--project', 'x'])).code).toBe(0);
  expect(JSON.parse(readFileSync(join(t.repo, '.matriarch.json'), 'utf8'))).toEqual({ project: 'x', profile: 'bot' });
});

test('pause / resume：hook 不输出、MCP 召回工具返回暂停说明；status 显示暂停', async () => {
  expect((await run(['pause'])).code).toBe(0);
  expect(isPaused()).toBe(true);
  saveProfile({ name: 'bot', server: 'http://127.0.0.1:9', kind: 'agent', memberId: 'A1', token: 'x' });
  writeFileSync(join(t.repo, '.matriarch.json'), JSON.stringify({ project: 'game', profile: 'bot' }));
  expect(await handleHook('claude', 'SessionStart', { session_id: 's1', cwd: t.repo, hook_event_name: 'SessionStart' } as any)).toBe('');
  expect(existsSync(join(home(), 'sessions'))).toBe(false); // 暂停时连会话记录也不写
  expect((await run(['status'])).out).toContain('已暂停');
  const { pausedResult } = await import('../src/onboard/state');
  expect(pausedResult()?.content[0]?.text).toContain('Matriarch 已暂停（matriarch resume 恢复）');
  expect((await run(['resume'])).code).toBe(0);
  expect(isPaused()).toBe(false);
  expect(pausedResult()).toBeNull();
  expect((await run(['status'])).out).not.toContain('已暂停');
});

test('self-uninstall：确认后移除各仓库接入、PATH 块与 bin；保留档案；未确认则不动', async () => {
  const { url } = await team();
  sys.execPath = fakeDownload();
  writeFileSync(join(fakeHome, '.zshrc'), '# mine\n');
  await run(['self-install', '--server', url, '--name', 'alice']);
  fakeTool('claude');
  writeFileSync(join(t.repo, 'CLAUDE.md'), '# 原文\n');
  expect((await run(['install'])).code).toBe(0);

  const cancelled = await run(['self-uninstall']);
  expect(cancelled.code).toBe(0);
  expect(cancelled.out).toContain('已取消');
  expect(existsSync(join(home(), 'bin', 'matriarch'))).toBe(true);

  const r = await run(['self-uninstall'], { confirm: async () => true });
  expect(r.code).toBe(0);
  expect(readFileSync(join(t.repo, 'CLAUDE.md'), 'utf8')).toBe('# 原文\n');
  expect(existsSync(join(t.repo, '.mcp.json'))).toBe(false);
  expect(readFileSync(join(fakeHome, '.zshrc'), 'utf8')).toBe('# mine\n');
  expect(existsSync(join(home(), 'bin'))).toBe(false);
  expect(Object.keys(loadProfiles()).sort()).toEqual(['agent', 'me']);
  expect(r.out).toContain('matriarch@laptop');
  expect(r.out).toContain('保留');
  expect(readInstalls()).toEqual([]);
});

test('self-uninstall --purge --yes：吊销本机 Agent 令牌并删除整个数据目录；已不存在的仓库跳过', async () => {
  const { url } = await team();
  sys.execPath = fakeDownload();
  await run(['self-install', '--server', url, '--name', 'alice']);
  const agent = getProfile('agent')!;
  const { recordInstall } = await import('../src/onboard/state');
  recordInstall(join(t.root, 'gone-repo'), 'claude');
  const r = await run(['self-uninstall', '--purge', '--yes']);
  expect(r.code).toBe(0);
  expect(r.out).toContain('gone-repo');
  expect(existsSync(home())).toBe(false);
  expect(existsSync(join(fakeHome, '.zshrc'))).toBe(false);
  await expect(new Api(agent).get('/me')).rejects.toThrow();
});

test('self-uninstall --purge 需要第二次确认', async () => {
  saveProfile({ name: 'me', server: 'http://127.0.0.1:9', kind: 'human', memberId: 'U1', token: 'x' });
  let asked = 0;
  const r = await run(['self-uninstall', '--purge'], { confirm: async () => ++asked === 1 });
  expect(asked).toBe(2);
  expect(r.code).toBe(0);
  expect(existsSync(join(home(), 'config.json'))).toBe(true);
});

test('Windows 模拟：self-install 用 powershell 写用户 PATH；self-uninstall 用分离的 cmd 清理运行中的 exe', async () => {
  const { url } = await team();
  sys.platform = 'win32';
  sys.execPath = process.execPath; // 源码运行：不复制
  expect((await run(['self-install', '--server', url, '--name', 'alice'])).code).toBe(0);
  const ps = spawned.find((a) => a[0] === 'powershell');
  expect(ps?.[3]).toContain('SetEnvironmentVariable');
  expect(existsSync(join(fakeHome, '.zshrc'))).toBe(false);
  spawned = [];
  mkdirSync(join(home(), 'bin'), { recursive: true });
  writeFileSync(join(home(), 'bin', 'matriarch.exe'), 'x');
  sys.execPath = join(home(), 'bin', 'matriarch.exe');
  const r = await run(['self-uninstall', '--yes']);
  expect(r.code).toBe(0);
  expect(spawned.find((a) => a[0] === 'powershell')?.[3]).toContain('Where-Object');
  const cleanup = spawned.find((a) => a[0] === 'cmd');
  expect(cleanup?.[4]).toContain(`del /f /q "${join(home(), 'bin', 'matriarch.exe')}"`);
  expect(cleanup?.[4]).not.toContain('/s /q');
});

test('暂停时 MCP 的 search_memory / list_favorites / get_memory / capture_memory 返回暂停说明，恢复后正常', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { createMcpServer } = await import('../src/mcp/server');
  const { serverWithAgent } = await import('./local-helpers');
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const server = await createMcpServer(ctx.binding, { timeoutMs: 800, sessionKey: 'sess-pause', tool: 'claude-code' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const text = (r: any) => (r.content as { text: string }[]).map((c) => c.text).join('\n');
  try {
    await run(['pause']);
    const calls: [string, Record<string, unknown>][] = [
      ['search_memory', { query: 'x' }],
      ['list_favorites', {}],
      ['get_memory', { id: 'M1' }],
      ['capture_memory', { summary_of_attempts: 's', diff_scope: 'uncommitted' }],
    ];
    for (const [name, args] of calls) expect(text(await client.callTool({ name, arguments: args }))).toContain('Matriarch 已暂停（matriarch resume 恢复）');
    await run(['resume']);
    expect(text(await client.callTool({ name: 'search_memory', arguments: { query: 'x' } }))).not.toContain('已暂停');
  } finally {
    await client.close();
  }
});
