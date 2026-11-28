/**
 * 一期端到端（设计 §17 场景 1–10 中不依赖真实模型/Agent 的部分）。
 * 使用编译后的 output/matriarch-server 与 output/matriarch、fake 模型脚本；hook 用 fixture JSON 经 stdin 驱动。
 * 测试按顺序共享状态（同一个服务端、同一组仓库）。
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { http, McpClient, startE2E, type E2E } from './setup';

setDefaultTimeout(60_000);

let e: E2E;
let homeBefore: string[] = [];
type Http = ReturnType<typeof http>;
let admin: Http;
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
const mem: Record<string, string> = {};

const envA = () => ({ MATRIARCH_HOME: e.dirs.homeA });
const envB = () => ({ MATRIARCH_HOME: e.dirs.homeB });
const envM = () => ({ MATRIARCH_HOME: e.dirs.homeM });

function git(cwd: string, ...args: string[]): string {
  if (!cwd.startsWith(e.dirs.root)) throw new Error(`git 只允许在 ${e.dirs.root} 下运行`);
  const p = Bun.spawnSync(['git', ...args], { cwd, env: { PATH: process.env.PATH ?? '', HOME: e.dirs.home, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: e.dirs.root, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.com', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.com' } });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

function write(repo: string, path: string, text: string): void {
  mkdirSync(join(repo, path, '..'), { recursive: true });
  writeFileSync(join(repo, path), text);
}

async function ok(r: { code: number; stdout: string; stderr: string }) {
  if (r.code !== 0) throw new Error(`exit ${r.code}\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

async function mcp(env: Record<string, string>, cwd: string): Promise<McpClient> {
  const c = new McpClient(e.spawn(['mcp'], { ...env, MATRIARCH_TOOL: 'claude-code' }, cwd));
  await c.init();
  return c;
}

async function hook(env: Record<string, string>, event: string, input: Record<string, unknown>): Promise<string> {
  const r = await e.run(['hook', 'claude', event], env, { cwd: String(input.cwd), stdin: JSON.stringify({ hook_event_name: event, ...input }) });
  expect(r.code).toBe(0);
  return r.stdout;
}

async function memoryByTitle(title: string, status = 'active,pending'): Promise<any> {
  for (const s of status.split(',')) {
    const r = await admin.get(`/memories?project=${ids.game}&status=${s}&limit=200`);
    const m = r.body.memories.find((x: any) => x.title === title);
    if (m) return m;
  }
  return null;
}

beforeAll(async () => {
  e = await startE2E();
  homeBefore = e.homeSnapshot();
});

afterAll(async () => {
  await e?.stop();
});

test('1 启动与登录：admin/7410 登录有改密提示；后台网页与静态资源由二进制内嵌提供', async () => {
  const login = await http(e.server).post('/auth/login', { name: 'admin', password: '7410' });
  expect(login.status).toBe(200);
  expect(login.body.member.usingDefaultPassword).toBe(true);
  tokens.admin = login.body.token;
  ids.admin = login.body.member.id;
  admin = http(e.server, tokens.admin);

  const html = await (await fetch(`${e.server}/memories`)).text();
  expect(html).toContain('<div id="root">');
  const script = /<script[^>]+src="([^"]+)"/.exec(html)?.[1];
  expect(script).toBeTruthy();
  const js = await fetch(new URL(script!, e.server));
  expect(js.status).toBe(200);
  expect(await js.text()).toContain('matriarch.lang');
});

test('2 准备项目与成员：两个项目；人类自动获得默认 Agent；独立 Agent 维护者；角色分配', async () => {
  ids.game = (await admin.post('/projects', { code: 'game', name: '游戏' })).body.project.id;
  ids.tools = (await admin.post('/projects', { code: 'tools', name: '工具' })).body.project.id;
  for (const [key, name] of [['A', 'alice'], ['B', 'bob'], ['V', 'victor']] as const) {
    const r = await admin.post('/members', { name, kind: 'human', password: `pw-${name}` });
    expect(r.status).toBe(200);
  }
  const m = await admin.post('/members', { name: 'm-bot', kind: 'agent', ownerId: ids.admin });
  expect(m.status).toBe(200);
  const ci = await admin.post('/members', { name: 'ci-bot', kind: 'agent', ownerId: ids.admin });
  expect(ci.status).toBe(200);
  const members = (await admin.get('/members')).body.members as any[];
  const byName = (n: string) => members.find((x) => x.name === n);
  ids.A = byName('alice').id;
  ids.B = byName('bob').id;
  ids.V = byName('victor').id;
  ids.Abot = members.find((x) => x.ownerId === ids.A)?.id;
  ids.Bbot = members.find((x) => x.ownerId === ids.B)?.id;
  ids.M = byName('m-bot').id;
  ids.CI = byName('ci-bot').id;
  expect(ids.Abot && ids.Bbot).toBeTruthy();
  expect(members.find((x) => x.id === ids.Abot).kind).toBe('agent');

  const roles = [
    { memberId: ids.A, role: 'maintainer' }, { memberId: ids.Abot, role: 'member' },
    { memberId: ids.B, role: 'member' }, { memberId: ids.Bbot, role: 'member' },
    { memberId: ids.V, role: 'visitor' }, { memberId: ids.M, role: 'maintainer' }, { memberId: ids.CI, role: 'member' },
  ];
  const existing = (await admin.get(`/projects/${ids.game}/roles`)).body.roles.map((r: any) => ({ memberId: r.memberId, role: r.role }));
  const put = await admin.put(`/projects/${ids.game}/roles`, { roles: [...existing.filter((r: any) => !roles.some((x) => x.memberId === r.memberId)), ...roles] });
  expect(put.status).toBe(200);

  for (const [k, id] of [['Abot', ids.Abot], ['Bbot', ids.Bbot], ['M', ids.M], ['CI', ids.CI]] as const) {
    tokens[k] = (await admin.post(`/members/${id}/tokens`, { label: 'e2e' })).body.token;
    expect(tokens[k]).toBeTruthy();
  }
  for (const [k, name] of [['A', 'alice'], ['B', 'bob'], ['V', 'victor']] as const) tokens[k] = (await http(e.server).post('/auth/login', { name, password: `pw-${name}` })).body.token;

  // 自动生效类型（场景 5 用）与较小的 get_memory 会话上限（场景 6 用）
  expect((await admin.post('/types', { name: '自动生效', approval: 'auto', threshold: 85 })).status).toBe(200);
  const settings = (await admin.get('/settings')).body.settings;
  expect((await admin.patch('/settings', { recall: { ...settings.recall, getMemoryPerSession: 3 } })).status).toBe(200);
  expect((await admin.put('/models', { generator: { kind: 'fake', script: 'e2e-gen' }, reviewer: { kind: 'fake', script: 'e2e-rev' } })).status).toBe(200);
});

test('3 准备被测仓库与员工端：预埋坑；A、B 各自克隆并绑定 Agent 档案', async () => {
  const r = e.dirs.repo;
  git(r, 'init', '-q', '-b', 'main');
  write(r, 'package.json', JSON.stringify({ name: 'shop', dependencies: { 'left-pad': '1.3.0' } }, null, 2));
  write(r, 'src/cache.ts', 'export function build() {\n  return readCache(); // E_STALE_CACHE: build cache out of date\n}\n');
  write(r, 'src/image.ts', 'export const url = (id: string) => `/img/${id}.png`;\n');
  write(r, '.gitignore', 'node_modules\n.matriarch.json\n');
  git(r, 'add', '-A');
  git(r, 'commit', '-qm', 'init');

  for (const [env, profile, token] of [[envA(), 'bot', tokens.Abot], [envB(), 'bot', tokens.Bbot], [envM(), 'bot', tokens.M]] as const) {
    await ok(await e.run(['profile', 'add', '--name', profile, '--token', token!, '--server', e.server], env));
  }
  await ok(await e.run(['login', '--server', e.server, '--name', 'alice', '--profile', 'me'], { ...envA(), MATRIARCH_PASSWORD: 'pw-alice' }));
  await ok(await e.run(['login', '--server', e.server, '--name', 'bob', '--profile', 'me'], { ...envB(), MATRIARCH_PASSWORD: 'pw-bob' }));
  await ok(await e.run(['bind', '--project', 'game', '--profile', 'bot'], envA()));
  git(e.dirs.root, 'clone', '-q', r, e.dirs.repoB);
  await ok(await e.run(['bind', '--project', 'game', '--profile', 'bot'], envB(), { cwd: e.dirs.repoB }));
  const status = await ok(await e.run(['status'], envA()));
  expect(status).toContain('game');
});

test('4 创建记忆：MCP / 本地网页 / CI 三条路径，带触发条件；三个反例', async () => {
  // A-bot 修好构建缓存坑后经 MCP capture_memory 提交
  write(e.dirs.repo, 'src/cache.ts', 'export function build() {\n  clearCache();\n  return readCache();\n}\n');
  const a = await mcp(envA(), e.dirs.repo);
  const cap = await a.call('capture_memory', {
    summary_of_attempts: '改了代码运行结果不变。重启、删 dist 都无效；发现 .cache 没失效，在 build() 开头 clearCache() 后连续改 3 次都正确。',
    error_text: 'Error: E_STALE_CACHE: build cache out of date\n    at build (src/cache.ts:2)',
    diff_scope: 'uncommitted',
  });
  expect(cap.text).toContain('等待批准');
  git(e.dirs.repo, 'commit', '-qam', 'fix: clear build cache');
  const m1 = await memoryByTitle('构建缓存导致运行旧代码', 'pending');
  expect(m1.triggers.files).toEqual(['src/cache.ts']);
  expect(m1.triggers.errorSignatures).toEqual(['E_STALE_CACHE: build cache out of date']);
  mem.cache = m1.id;

  // 反例：未解决的问题经 capture_memory 提交 → 审查不通过
  write(e.dirs.repo, 'src/unsolved.ts', 'export const timeout = 30_000;\n');
  const uns = await a.call('capture_memory', { summary_of_attempts: 'UNSOLVED-MARK 支付回调偶发超时，加了超时也没用，还没找到原因。', diff_scope: 'uncommitted' });
  expect(uns.text).toContain('审查未通过');
  // 反例：低于 85 分 → 退回作者的消息中心
  write(e.dirs.repo, 'src/low.ts', 'export const fields = ["ts", "level", "msg"];\n');
  const low = await a.call('capture_memory', { summary_of_attempts: 'LOWSCORE-MARK 统一了日志字段，本地检查过日志输出。', diff_scope: 'uncommitted' });
  expect(low.text).toContain('70 分');
  a.close();
  git(e.dirs.repo, 'add', '-A');
  git(e.dirs.repo, 'commit', '-qm', 'wip: unsolved + low');
  await ok(await e.run(['sync'], envA()));
  const inbox = await ok(await e.run(['inbox'], envA()));
  expect(inbox).toContain('returned-to-author');
  expect(inbox).toContain('日志格式说明【待完善】');

  // A 在本地网页"创建记忆"：附加会话，预览后点"共享"
  await ok(await e.run(['bind', '--project', 'game', '--profile', 'me'], envA()));
  write(e.dirs.repo, 'src/image.ts', 'export const url = (id: string, hash: string) => `/img/${id}.${hash}.png`;\n');
  const slug = e.dirs.repo.replace(/[^a-zA-Z0-9]/g, '-');
  mkdirSync(join(e.dirs.sessions, slug), { recursive: true });
  writeFileSync(join(e.dirs.sessions, slug, 'sess-img.jsonl'), [
    { type: 'user', timestamp: '2026-11-28T09:00:00Z', message: { content: '换了商品图但还是显示旧图' } },
    { type: 'assistant', timestamp: '2026-11-28T09:01:00Z', message: { content: [{ type: 'text', text: '报错 E_IMG_STALE；清浏览器缓存无效，改为 URL 带内容哈希；left-pad 用来格式化哈希。' }] } },
  ].map((x) => JSON.stringify(x)).join('\n'));
  const ui = e.spawn(['ui', '--no-open', '--port', '0'], envA());
  const reader = ui.stdout.getReader();
  let printed = '';
  while (!/#t=[\w-]+/.test(printed)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`ui 没有输出地址：${printed}`);
    printed += new TextDecoder().decode(value);
  }
  const url = new URL(/http:\/\/127\.0\.0\.1:\d+\/#t=[\w-]+/.exec(printed)![0]);
  const token = url.hash.slice(3);
  const local = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${url.origin}${path}`, { method, headers: { 'x-matriarch-local': token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
  };
  expect(await (await fetch(`${url.origin}/capture`)).text()).toContain('<div id="root">');
  expect((await fetch(`${url.origin}/local/context`)).status).toBe(403);
  const sessions = (await local('GET', '/local/sessions')).body.sessions;
  expect(sessions.map((s: any) => s.id)).toContain('sess-img');
  const draft = (await local('POST', '/local/drafts', { scope: { kind: 'uncommitted' }, sessionId: 'sess-img' })).body.draft;
  expect(draft.candidate.title).toBe('商品图缓存不刷新');
  expect(draft.candidate.triggers.errorSignatures).toEqual(['E_IMG_STALE']);
  expect(draft.candidate.appliesTo).toEqual([{ pkg: 'left-pad', range: '1.x' }]);
  const { projectId: _p, authorId: _a, tool: _t, source: _s, threadId: _th, ...edits } = draft.candidate;
  const shared = await local('POST', `/local/api/drafts/${draft.id}/share`, { edits });
  expect({ status: shared.status, ...shared.body }).toMatchObject({ status: 200, kind: 'pending' });
  mem.image = shared.body.memoryId;
  git(e.dirs.repo, 'commit', '-qam', 'fix: image url hash');

  // 反例：验证结果为空时"共享"不可用（服务端拒绝；命令行 --action share 也拒绝）
  write(e.dirs.repo, 'src/verify.ts', 'export const skipAuth = false; // VERIFY-EMPTY-MARK\n');
  const d2 = (await local('POST', '/local/drafts', { scope: { kind: 'uncommitted' } })).body.draft;
  expect(d2.candidate.body.verification).toBe('');
  const refused = await local('POST', `/local/api/drafts/${d2.id}/share`, {});
  expect(refused.status).toBe(422);
  expect(refused.body.code).toBe('VERIFICATION_REQUIRED');
  ui.kill();
  const cli = await e.run(['capture', '--uncommitted', '--action', 'share'], { ...envA() }, { stdin: '' });
  expect(cli.code).toBe(2);
  expect(cli.stdout).toContain('不能共享');
  rmSync(join(e.dirs.repo, 'src/verify.ts'));

  // CI：已被覆盖的提交被跳过，新提交正常处理（自动生效类型）
  const ciEnv = { MATRIARCH_TOKEN: tokens.CI!, MATRIARCH_SERVER: e.server, MATRIARCH_PROJECT: 'game' };
  const head1 = git(e.dirs.repo, 'rev-parse', 'HEAD');
  const skipped = await ok(await e.run(['submit-diff', '--base', `${head1}~1`, '--head', head1], ciEnv));
  expect(skipped).toContain('跳过');
  write(e.dirs.repo, 'src/auto.ts', 'export const backoff = (n: number) => 2 ** n * 100;\n');
  git(e.dirs.repo, 'add', '-A');
  git(e.dirs.repo, 'commit', '-qm', 'fix: exponential backoff AUTO-MARK');
  const head2 = git(e.dirs.repo, 'rev-parse', 'HEAD');
  const processed = await ok(await e.run(['submit-diff', '--base', head1, '--head', head2], ciEnv));
  expect(processed).toContain('已生效');
  mem.auto = (await memoryByTitle('定时任务重试间隔要指数退避', 'active')).id;

  // 命令行路径（人类 A）：生成一条待批准，用于"A 不能批准自己"
  write(e.dirs.repo, 'src/round.ts', 'export const cents = (yuan: number) => Math.round(yuan * 100);\n');
  git(e.dirs.repo, 'add', '-A');
  git(e.dirs.repo, 'commit', '-qm', 'fix: integer cents HUMAN-CLI-MARK');
  const human = await ok(await e.run(['capture', '--commit', '--action', 'share'], envA()));
  expect(human).toContain('待批准');
  mem.round = (await memoryByTitle('订单金额必须用整数分计算', 'pending')).id;
  await ok(await e.run(['bind', '--project', 'game', '--profile', 'bot'], envA()));
});

test('5 批准：人类维护者后台批准；M-bot 经 MCP 批准；自动生效；A 不能批准自己的；撤销一次批准', async () => {
  const A = http(e.server, tokens.A);
  const selfApprove = await A.post(`/memories/${mem.round}/approve`);
  expect(selfApprove.status).toBe(403);
  expect(selfApprove.body.code).toBe('SAME_PARTY');
  const abotByA = await A.post(`/memories/${mem.cache}/approve`);
  expect(abotByA.body.code).toBe('SAME_PARTY');

  expect((await admin.post(`/memories/${mem.cache}/approve`)).status).toBe(200);

  const m = await mcp(envM(), e.dirs.repo);
  const events = await m.call('list_events', { type: 'pending-approval' });
  const line = events.text.split('\n').find((l) => l.includes(mem.image!));
  expect(line).toBeTruthy();
  const eventId = /\[([^\]]+)\]/.exec(line!)![1]!;
  expect((await m.call('resolve_event', { id: eventId, action: 'approve' })).text).toContain('已处理');
  m.close();
  expect((await admin.get(`/memories/${mem.image}`)).body.memory.status).toBe('active');
  expect((await admin.get(`/memories/${mem.auto}`)).body.memory.status).toBe('active');

  // 撤销一次批准：批准 round 后撤销 → 回到待审核
  expect((await admin.post(`/memories/${mem.round}/approve`)).status).toBe(200);
  const audit = (await admin.get(`/audit?target=${mem.round}&limit=10`)).body.entries.find((x: any) => x.action === 'approve');
  expect((await admin.post(`/memories/${mem.round}/undo/${audit.id}`)).status).toBe(200);
  expect((await admin.get(`/memories/${mem.round}`)).body.memory.status).toBe('pending');
});

test('6 召回：改文件前、报错时、主动检索；get_memory 上限；会话结束判定避坑；读取记录可见范围', async () => {
  git(e.dirs.repoB, 'pull', '-q');
  await ok(await e.run(['sync'], envB(), { cwd: e.dirs.repoB }));
  const cwd = e.dirs.repoB;

  const start = await hook(envB(), 'SessionStart', { session_id: 's1', cwd, source: 'startup' });
  expect(start).toContain('search_memory');
  const pre = await hook(envB(), 'PreToolUse', { session_id: 's1', cwd, tool_name: 'Edit', tool_input: { file_path: join(cwd, 'src/cache.ts'), old_string: 'a', new_string: 'b' } });
  const ctx = JSON.parse(pre).hookSpecificOutput.additionalContext as string;
  expect(ctx).toContain('构建缓存导致运行旧代码');
  expect(ctx).toContain('召回理由：你正在改 src/cache.ts');
  expect(await hook(envB(), 'PostToolUse', { session_id: 's1', cwd, tool_name: 'Bash', tool_input: { command: 'bun run build' }, tool_response: { stdout: 'built ok', exit_code: 0 } })).toBe('');
  await hook(envB(), 'Stop', { session_id: 's1', cwd, stop_hook_active: false });

  // 报错时召回（另一个会话，不结束）
  const err = await hook(envB(), 'PostToolUseFailure', { session_id: 's2', cwd, tool_name: 'Bash', tool_input: { command: 'bun run build' }, error: 'Exit code 1\nError: E_STALE_CACHE: build cache out of date' });
  expect(JSON.parse(err).hookSpecificOutput.additionalContext).toContain('这个错误团队遇到过');

  // 主动检索 → 读取 → 反馈；get_memory 不超过会话上限（3）
  const b = await mcp(envB(), cwd);
  const found = await b.call('search_memory', { query: 'E_STALE_CACHE' });
  expect(found.text).toContain(mem.cache!);
  expect((await b.call('get_memory', { id: mem.cache! })).text).toContain('clearCache');
  expect((await b.call('feedback_memory', { id: mem.cache!, value: 'useful' })).isError).toBe(false);
  await b.call('get_memory', { id: mem.image! });
  await b.call('get_memory', { id: mem.auto! });
  expect((await b.call('get_memory', { id: mem.cache! })).text).toContain('额度（3 条）已用完');
  b.close();

  await ok(await e.run(['sync'], envB(), { cwd }));
  const mine = (await http(e.server, tokens.B).get(`/stats?project=${ids.game}&mine=1`)).body;
  expect(mine.avoided).toBeGreaterThanOrEqual(1);
  expect(mine.reminded).toBeGreaterThanOrEqual(1);
  expect((await admin.get(`/stats?project=${ids.game}`)).body.avoided).toBeGreaterThanOrEqual(1);

  const readsB = (await http(e.server, tokens.B).get(`/reads?member=${ids.Bbot}`)).body.reads as any[];
  expect(readsB.some((r) => r.kind === 'inject' && String(r.reason).includes('你正在改 src/cache.ts'))).toBe(true);
  expect((await admin.get(`/reads?member=${ids.Bbot}`)).body.reads.length).toBe(readsB.length);
  const byV = await http(e.server, tokens.V).get(`/reads?member=${ids.Bbot}`);
  expect(byV.status === 403 || (byV.body.reads ?? []).length === 0).toBe(true);
});

test('7 漏召回：不做改文件前召回，直接踩坑报错 → 生成漏召回事件', async () => {
  const cwd = e.dirs.repoB;
  await hook(envB(), 'PostToolUseFailure', { session_id: 's3', cwd, tool_name: 'Bash', tool_input: { command: 'bun run build' }, error: 'Exit code 1\nError: E_STALE_CACHE: build cache out of date' });
  await hook(envB(), 'PostToolUse', { session_id: 's3', cwd, tool_name: 'Bash', tool_input: { command: 'bun run build' }, tool_response: { stdout: 'built', exit_code: 0 } });
  const stop = await hook(envB(), 'Stop', { session_id: 's3', cwd, stop_hook_active: false });
  expect(JSON.parse(stop).decision).toBe('block');
  await ok(await e.run(['sync'], envB(), { cwd }));
  const events = (await admin.get(`/events?project=${ids.game}&type=missed-recall`)).body.events as any[];
  expect(events.some((x) => x.memoryId === mem.cache)).toBe(true);
});

test('8 收藏与点赞：B 收藏后 B-bot list_favorites 拿到；A 点赞计入排行；B 不能给 B-bot 的记忆点赞', async () => {
  const B = http(e.server, tokens.B);
  expect((await B.post(`/memories/${mem.image}/favorite`)).status).toBe(200);
  const b = await mcp(envB(), e.dirs.repoB);
  expect((await b.call('list_favorites')).text).toContain('商品图缓存不刷新');

  // B-bot 自己提交一条（自动生效类型）
  write(e.dirs.repoB, 'src/bconf.ts', 'export const encoding = "utf-8";\n');
  expect((await b.call('capture_memory', { summary_of_attempts: 'BBOT-MARK 配置文件带 BOM 导致解析失败，去 BOM 后启动成功。', diff_scope: 'uncommitted' })).text).toContain('已生效');
  b.close();
  const bconf = await memoryByTitle('配置文件要用 UTF-8 无 BOM', 'active');
  const own = await B.post(`/memories/${bconf.id}/like`);
  expect(own.status).toBe(403);

  // A 不能给自己（A 创建的）记忆点赞；给别人的点赞计入排行
  const A = http(e.server, tokens.A);
  expect((await A.post(`/memories/${mem.image}/like`)).body.code).toBe('SAME_PARTY');
  expect((await A.post(`/memories/${bconf.id}/like`)).status).toBe(200);
  expect((await admin.post(`/memories/${bconf.id}/like`)).status).toBe(200);
  const ranking = (await admin.get(`/ranking?project=${ids.game}&by=likes&range=all`)).body.items as any[];
  expect(ranking[0]).toMatchObject({ id: bconf.id, value: 2 });
  const abotLike = await http(e.server, tokens.Abot).post(`/memories/${mem.cache}/like`);
  expect(abotLike.status).toBe(403);
});

test('9 证据与版本：删证据文件 → "证据已失效"并生成事件；改依赖版本 → "版本可能不适用"', async () => {
  rmSync(join(e.dirs.repoB, 'src/cache.ts'));
  write(e.dirs.repoB, 'package.json', JSON.stringify({ name: 'shop', dependencies: { 'left-pad': '2.0.0' } }, null, 2));
  const b = await mcp(envB(), e.dirs.repoB);
  expect((await b.call('get_memory', { id: mem.cache! })).text).toContain('证据已失效');
  expect((await b.call('get_memory', { id: mem.image! })).text).toContain('版本可能不适用');
  b.close();
  await ok(await e.run(['sync'], envB(), { cwd: e.dirs.repoB }));
  const events = (await admin.get(`/events?project=${ids.game}&type=evidence-invalid`)).body.events as any[];
  expect(events.some((x) => x.memoryId === mem.cache)).toBe(true);
  git(e.dirs.repoB, 'checkout', '-q', '--', 'src/cache.ts', 'package.json');
});

test('10 反例与安全：访客不能创建；B-bot 无管理工具且管理 API 被拒；个人记忆不在服务端；一键暂停；回收站恢复', async () => {
  const V = http(e.server, tokens.V);
  const vDraft = await V.post('/drafts', { projectId: ids.game, source: { kind: 'web', ref: '' }, tool: null, diff: 'diff --git a/x b/x\n+1' });
  expect(vDraft.status).toBe(403);

  const b = await mcp(envB(), e.dirs.repoB);
  const tools = await b.tools();
  expect(tools).toContain('search_memory');
  expect(tools).not.toContain('resolve_event');
  expect(tools).not.toContain('admin_members');
  const Bbot = http(e.server, tokens.Bbot);
  expect((await Bbot.get('/members')).status).toBe(403);
  expect((await Bbot.patch('/settings', { pollSeconds: 5 })).status).toBe(403);

  // 退回的候选存为个人记忆：只在本机，服务端数据库里没有
  const inbox = await ok(await e.run(['inbox'], envA()));
  const returnedId = inbox.split('\n').find((l) => l.includes('日志格式说明【待完善】'))!.split('\t')[0]!;
  expect(await ok(await e.run(['inbox', 'save', returnedId], envA()))).toContain('已存为个人记忆');
  expect(await ok(await e.run(['personal'], envA()))).toContain('日志格式说明【待完善】');
  const db = new Database(join(e.dirs.data, 'matriarch.sqlite'), { readonly: true });
  const inMemories = db.query("select count(*) n from memories where title = '日志格式说明【待完善】'").get() as { n: number };
  db.close();
  expect(inMemories.n).toBe(0);

  // 一键暂停：系统 AI 与 Agent 写操作停止，检索仍可用
  expect((await admin.post('/ai/pause')).status).toBe(200);
  expect((await Bbot.post(`/memories/${mem.cache}/feedback`, { value: 'useful' })).status).toBe(423);
  expect((await b.call('search_memory', { query: '商品图' })).text).toContain('商品图缓存不刷新');
  write(e.dirs.repoB, 'src/paused.ts', 'export const p = 1;\n');
  expect((await b.call('capture_memory', { summary_of_attempts: '暂停期间提交 src/cache.ts 相关经验', diff_scope: 'uncommitted' })).text).toMatch(/暂停/);
  b.close();
  expect((await admin.post('/ai/unpause')).status).toBe(200);

  // 删除后从回收站恢复
  expect((await admin.post(`/memories/${mem.auto}/delete`)).status).toBe(200);
  const recycle = (await admin.get(`/recycle?project=${ids.game}`)).body.memories as any[];
  expect(recycle.some((x) => x.id === mem.auto)).toBe(true);
  expect((await admin.post(`/memories/${mem.auto}/restore`)).status).toBe(200);
  expect((await admin.get(`/memories/${mem.auto}`)).body.memory.status).toBe('active');
});

test('全程没有写入 HOME：子进程的主目录仍然为空', () => {
  expect(e.homeSnapshot()).toEqual(homeBefore);
});
