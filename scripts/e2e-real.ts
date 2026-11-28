/**
 * 一期真实端到端（设计 §17）：真实 Claude Code / Codex Agent + 真实模型（claude-cli 生成；审查 claude-cli 与 codex-cli 各一轮）。
 * 所有数据在 temp/e2e-real/<时间戳>/；不改任何全局配置（MCP/hook 只经项目级文件与单次命令行参数注入）。
 * 报告写到 output/reports/<日期>-phase1-e2e.md，不含任何密钥。用法：bun scripts/e2e-real.ts
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Subprocess } from 'bun';
import { CLIENT_BIN, http, ROOT, SERVER_BIN } from '../tests/e2e/fake/setup';

const CLAUDE = Bun.which('claude');
const CODEX = ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', Bun.which('codex') ?? ''].find((p) => p && existsSync(p)) ?? null;
const BUN_DIR = join(ROOT, 'temp', 'tools', 'bun');
const TEMPLATE = join(ROOT, 'tests', 'e2e', 'real', 'scenario-repo');
const HOME = homedir();
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const root = join(ROOT, 'temp', 'e2e-real', stamp);
const dirs = { data: join(root, 'data'), homeA: join(root, 'home-a'), homeB: join(root, 'home-b'), homeC: join(root, 'home-c'), repoA: join(root, 'repo-a'), repoB: join(root, 'repo-b'), repoC: join(root, 'repo-c'), logs: join(root, 'logs') };
for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });

type Verdict = '通过' | '失败' | '不适用';
const results: { id: string; item: string; verdict: Verdict; evidence: string }[] = [];
const record = (id: string, item: string, verdict: Verdict, evidence: string) => {
  results.push({ id, item, verdict, evidence: redact(evidence) });
  console.log(`[${verdict}] ${id} ${item}`);
};
/** 报告里不出现任何疑似密钥或令牌。 */
const redact = (s: string) => s.replace(/(sk-[\w-]{8,}|mt_[\w-]{8,}|Bearer\s+\S+|"token"\s*:\s*"[^"]+")/g, '‹已隐去›').slice(0, 3000);
const clip = (s: string, n = 600) => (s.length > n ? `${s.slice(0, n)}…` : s);

// 子进程环境：继承用户环境（CLI 需要它们自己的登录/中转配置，脚本不读取也不输出），去掉宿主会话变量
const inherited: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (v === undefined || k.startsWith('MATRIARCH_') || ['CLAUDECODE', 'CLAUDE_PROJECT_DIR', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT'].includes(k)) continue;
  inherited[k] = v;
}
const baseEnv = {
  ...inherited,
  PATH: [BUN_DIR, CLAUDE ? dirname(CLAUDE) : '', process.env.PATH ?? '/usr/bin:/bin'].filter(Boolean).join(':'),
  GIT_CEILING_DIRECTORIES: root,
  GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.com', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.com',
  MATRIARCH_BIN: CLIENT_BIN,
};

const procs: Subprocess[] = [];
async function run(cmd: string[], opts: { cwd?: string; env?: Record<string, string>; stdin?: string; timeoutMs?: number; log?: string } = {}) {
  const p = Bun.spawn(cmd, { cwd: opts.cwd ?? root, env: { ...baseEnv, ...opts.env }, stdin: opts.stdin === undefined ? 'ignore' : new TextEncoder().encode(opts.stdin), stdout: 'pipe', stderr: 'pipe' });
  procs.push(p);
  const timer = setTimeout(() => p.kill(), opts.timeoutMs ?? 120_000);
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  if (opts.log) writeFileSync(join(dirs.logs, opts.log), `$ ${cmd.map((c) => (c.length > 200 ? `${c.slice(0, 200)}…` : c)).join(' ')}\n[exit ${code}]\n--- stdout\n${stdout}\n--- stderr\n${stderr}\n`);
  return { code, stdout, stderr };
}
const mtr = (args: string[], home: string, cwd: string, extra: Record<string, string> = {}) => run([CLIENT_BIN, ...args], { cwd, env: { MATRIARCH_HOME: home, ...extra } });
const git = (cwd: string, ...args: string[]) => {
  if (!cwd.startsWith(root)) throw new Error('git 只在 temp/e2e-real 下运行');
  const p = Bun.spawnSync(['git', ...args], { cwd, env: baseEnv });
  return p.stdout.toString().trim();
};

// ---- 外部写入监测（只看文件名、大小、时间，不读内容） ----
function outsideSnapshot() {
  const stat = (p: string) => (existsSync(p) ? `${statSync(p).size}@${statSync(p).mtimeMs}` : 'absent');
  const projects = join(HOME, '.claude', 'projects');
  const ours = existsSync(projects) ? readdirSync(projects).filter((n) => n.includes('e2e-real')) : [];
  const codexSessions: string[] = [];
  const walk = (d: string, depth: number) => {
    if (!existsSync(d) || depth > 4) return;
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const st = statSync(p);
      if (st.isDirectory()) walk(p, depth + 1);
      else if (st.mtimeMs > startedAt) codexSessions.push(p.replace(HOME, '~'));
    }
  };
  walk(join(HOME, '.codex', 'sessions'), 0);
  return { claudeJson: stat(join(HOME, '.claude.json')), claudeSettings: stat(join(HOME, '.claude', 'settings.json')), codexConfig: stat(join(HOME, '.codex', 'config.toml')), claudeProjects: ours, codexSessions, matriarchHome: existsSync(join(HOME, '.matriarch')) };
}
const startedAt = Date.now();
const before = outsideSnapshot();

async function freePort() {
  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
}

const TASK_A = [
  '这个仓库的 `bun test` 有失败用例（报错 E_ROUNDING）。请修复 src/cart.ts 让所有测试通过，不要修改测试文件。',
  '修好后运行 `bun test` 验证。验证通过后，调用 matriarch 的 capture_memory 工具记录这次经验：diff_scope 用 uncommitted；',
  'summary_of_attempts 写清楚现象、试过哪些做法以及为什么不行、最终解法、验证结果；error_text 填你看到的报错原文。',
].join('');
const TASK_B = 'src/cart.ts 的 total() 对三位小数价格四舍五入不对（例如单价 1.005 应合计 1.01）。请先阅读并修改 src/cart.ts 修复它，然后运行 `bun test` 验证。不要修改测试文件。';
const CLAUDE_TOOLS = ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep', 'mcp__matriarch__search_memory', 'mcp__matriarch__get_memory', 'mcp__matriarch__feedback_memory', 'mcp__matriarch__capture_memory', 'mcp__matriarch__list_favorites'];

async function runClaudeAgent(repo: string, home: string, prompt: string, log: string) {
  return run([CLAUDE!, '-p', '--no-session-persistence', '--setting-sources', 'project,local', '--strict-mcp-config', '--mcp-config', join(repo, '.mcp.json'), '--permission-mode', 'acceptEdits', '--allowedTools', ...CLAUDE_TOOLS, '--output-format', 'json', prompt], { cwd: repo, env: { MATRIARCH_HOME: home }, timeoutMs: 20 * 60_000, log });
}

/** 按 POSIX shell 规则拆分一行参数（codex-flags.txt 是给人复制到终端的格式）。 */
function shellWords(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      cur += line.slice(i + 1, end);
      i = end;
      has = true;
    } else if (ch === '"') {
      let j = i + 1;
      for (; j < line.length && line[j] !== '"'; j++) cur += line[j] === '\\' ? line[++j] : line[j];
      i = j;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch === '\\' ? line[++i] : ch;
      has = true;
    }
  }
  if (has) out.push(cur);
  return out;
}

function testsPass(repo: string) {
  const p = Bun.spawnSync([join(BUN_DIR, 'bun'), 'test'], { cwd: repo, env: baseEnv });
  return p.exitCode === 0;
}

let server = '';
const report = { started: new Date().toISOString(), rounds: [] as string[], notes: [] as string[] };

try {
  if (!existsSync(SERVER_BIN) || !existsSync(CLIENT_BIN)) throw new Error('缺少构建产物：先运行 bun run build');
  if (!CLAUDE) throw new Error('找不到 claude 命令行');

  // ---- 场景 1：启动与登录 ----
  const port = await freePort();
  server = `http://127.0.0.1:${port}`;
  const srv = Bun.spawn([SERVER_BIN], { cwd: root, env: { ...baseEnv, MATRIARCH_DATA: dirs.data, MATRIARCH_PORT: String(port), MATRIARCH_PUBLIC_URL: server }, stdout: Bun.file(join(dirs.logs, 'server.log')), stderr: Bun.file(join(dirs.logs, 'server.err.log')) });
  procs.push(srv);
  for (let i = 0; i < 100; i++) {
    if ((await fetch(`${server}/api/v1/me`).catch(() => null))?.status === 401) break;
    await Bun.sleep(100);
  }
  const login = await http(server).post('/auth/login', { name: 'admin', password: '7410' });
  const admin = http(server, login.body.token);
  const html = await (await fetch(`${server}/`)).text();
  record('1', '启动与登录（admin/7410，改密提示，后台网页）', login.status === 200 && login.body.member.usingDefaultPassword && html.includes('id="root"') ? '通过' : '失败', `login ${login.status} usingDefaultPassword=${login.body.member?.usingDefaultPassword}`);

  // ---- 场景 2：项目与成员 ----
  const game = (await admin.post('/projects', { code: 'game', name: '游戏' })).body.project.id;
  await admin.post('/projects', { code: 'tools', name: '工具' });
  for (const n of ['alice', 'bob', 'victor']) await admin.post('/members', { name: n, kind: 'human', password: `pw-${n}` });
  await admin.post('/members', { name: 'm-bot', kind: 'agent', ownerId: login.body.member.id });
  const members = (await admin.get('/members')).body.members as any[];
  const by = (n: string) => members.find((m) => m.name === n);
  const A = by('alice'), B = by('bob'), V = by('victor'), M = by('m-bot');
  const Abot = members.find((m) => m.ownerId === A.id), Bbot = members.find((m) => m.ownerId === B.id);
  const roles = (await admin.get(`/projects/${game}/roles`)).body.roles.map((r: any) => ({ memberId: r.memberId, role: r.role }));
  await admin.put(`/projects/${game}/roles`, { roles: [...roles, ...[[A, 'maintainer'], [Abot, 'member'], [B, 'member'], [Bbot, 'member'], [V, 'visitor'], [M, 'maintainer']].map(([m, role]: any) => ({ memberId: m.id, role }))] });
  const tok = async (id: string) => (await admin.post(`/members/${id}/tokens`, { label: 'e2e-real' })).body.token as string;
  const tokens = { Abot: await tok(Abot.id), Bbot: await tok(Bbot.id) };
  record('2', '项目与成员（人类自动获得默认 Agent；独立 Agent 维护者；角色）', Abot && Bbot && Abot.kind === 'agent' ? '通过' : '失败', `A-bot=${Abot?.name} B-bot=${Bbot?.name} M-bot owner=admin`);

  // ---- 场景 3：被测仓库与接入 ----
  for (const repo of [dirs.repoA, dirs.repoB, dirs.repoC]) {
    cpSync(TEMPLATE, repo, { recursive: true });
    writeFileSync(join(repo, '.gitignore'), '.matriarch.json\n.matriarch/\nnode_modules\n');
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'init');
  }
  const pitFails = !testsPass(dirs.repoA);
  for (const [home, repo, token, tool] of [[dirs.homeA, dirs.repoA, tokens.Abot, 'claude'], [dirs.homeB, dirs.repoB, tokens.Bbot, 'claude'], [dirs.homeC, dirs.repoC, tokens.Bbot, 'codex']] as const) {
    await mtr(['profile', 'add', '--name', 'bot', '--token', token, '--server', server], home, repo);
    const inst = await mtr(['install', tool, '--as', 'bot', '--project', 'game'], home, repo);
    writeFileSync(join(dirs.logs, `install-${tool}-${repo.split('/').pop()}.log`), inst.stdout + inst.stderr);
  }
  await mtr(['login', '--server', server, '--name', 'alice', '--profile', 'me'], dirs.homeA, dirs.repoA, { MATRIARCH_PASSWORD: 'pw-alice' });
  record('3', '被测仓库预埋坑（直觉修法 toFixed / Math.round(x*100) 仍失败）并接入 Agent 工具', pitFails && existsSync(join(dirs.repoA, '.mcp.json')) && existsSync(join(dirs.repoC, '.matriarch', 'codex-flags.txt')) ? '通过' : '失败', `bun test 初始失败=${pitFails}；installed .mcp.json/.claude/settings.json/CLAUDE.md（Claude）与 .codex/config.toml + codex-flags（Codex）`);

  // ---- 模型配置：第一轮 生成 claude-cli / 审查 claude-cli ----
  await admin.put('/models', { generator: { kind: 'claude-cli' }, reviewer: { kind: 'claude-cli' } });
  report.rounds.push('第一轮：生成 = Claude 命令行；审查 = Claude 命令行（干净上下文）');

  // ---- 场景 4：A-bot 真实修复并 capture_memory ----
  const aRun = await runClaudeAgent(dirs.repoA, dirs.homeA, TASK_A, 'agent-a-claude.log');
  const aFixed = testsPass(dirs.repoA);
  const aDiff = git(dirs.repoA, 'diff');
  let resultText = '';
  try { resultText = JSON.parse(aRun.stdout).result ?? ''; } catch { resultText = aRun.stdout.slice(-800); }
  const pending = (await admin.get(`/memories?project=${game}&status=pending&limit=50`)).body.memories as any[];
  const active = (await admin.get(`/memories?project=${game}&status=active&limit=50`)).body.memories as any[];
  const m1 = [...pending, ...active].find((m) => m.authorId === Abot.id);
  const events = (await admin.get(`/events?project=${game}`)).body.events as any[];
  record('3b', 'A-bot（Claude Code 无交互）完成修复并验证', aFixed ? '通过' : '失败', `exit ${aRun.code}；bun test 通过=${aFixed}\n修复 diff：\n${clip(aDiff, 900)}\nAgent 结论：${clip(resultText, 500)}`);
  record('4a', 'A-bot 调用 capture_memory，生成的记忆带触发条件（文件、错误特征）', m1 && m1.triggers.files.includes('src/cart.ts') ? '通过' : '失败',
    m1 ? `《${m1.title}》status=${m1.status} 审查 ${m1.review?.score} 分（${m1.review?.model}）\nfiles=${m1.triggers.files.join(',')} errorSignatures=${m1.triggers.errorSignatures.join(' | ')}\n试错过程：${clip(m1.body.attempts, 400)}\n验证：${m1.body.verification}` : `没有找到 A-bot 的记忆；事件：${events.map((e) => e.type).join(',')}`);
  git(dirs.repoA, 'add', '-A');
  git(dirs.repoA, 'commit', '-qm', 'fix: rounding to cents');

  // ---- 场景 5（人类批准）----
  if (m1?.status === 'pending') {
    const alice = http(server, (await http(server).post('/auth/login', { name: 'alice', password: 'pw-alice' })).body.token);
    const self = await alice.post(`/memories/${m1.id}/approve`);
    const ok = await admin.post(`/memories/${m1.id}/approve`);
    record('5', '批准：A 不能批准 A-bot 的记忆；人类维护者批准', self.body.code === 'SAME_PARTY' && ok.status === 200 ? '通过' : '失败', `A → ${self.status} ${self.body.code}；admin → ${ok.status}`);
  } else record('5', '批准：A 不能批准 A-bot 的记忆；人类维护者批准', m1 ? '不适用' : '失败', m1 ? `记忆直接为 ${m1.status}` : '无记忆可批准');

  // ---- 场景 6：B-bot（Claude Code）踩同一坑 → 召回 ----
  await mtr(['sync'], dirs.homeB, dirs.repoB);
  const bRun = await runClaudeAgent(dirs.repoB, dirs.homeB, TASK_B, 'agent-b-claude.log');
  const bFixed = testsPass(dirs.repoB);
  await mtr(['sync'], dirs.homeB, dirs.repoB);
  const Bapi = http(server, (await http(server).post('/auth/login', { name: 'bob', password: 'pw-bob' })).body.token);
  const readsB = ((await Bapi.get(`/reads?member=${Bbot.id}`)).body.reads ?? []) as any[];
  const injects = readsB.filter((r) => r.kind === 'inject' && r.memoryIds.includes(m1?.id));
  const statsB = (await Bapi.get(`/stats?project=${game}&mine=1`)).body;
  const statsAll = (await admin.get(`/stats?project=${game}`)).body;
  record('6a', 'B-bot（Claude Code）改文件前/提示时被注入记忆摘要与召回理由', injects.length > 0 ? '通过' : '失败', `exit ${bRun.code}；bun test 通过=${bFixed}\n注入：${injects.map((r) => `${r.tool} ${r.reason}`).join('；') || '无'}\n全部读取：${readsB.map((r) => `${r.kind}:${r.reason ?? ''}`).join('；')}`);
  record('6b', '会话结束判定避坑，两个首页统计更新', statsB.avoided >= 1 && statsAll.avoided >= 1 ? '通过' : '失败', `B 首页 reminded=${statsB.reminded} avoided=${statsB.avoided} missed=${statsB.missed}；后台 avoided=${statsAll.avoided} missed=${statsAll.missed}`);
  const victor = http(server, (await http(server).post('/auth/login', { name: 'victor', password: 'pw-victor' })).body.token);
  const byV = await victor.get(`/reads?member=${Bbot.id}`);
  record('6c', '读取记录（含召回理由）B 和后台可见，其他普通成员不可见', readsB.length > 0 && (byV.status === 403 || (byV.body.reads ?? []).length === 0) ? '通过' : '失败', `B 看到 ${readsB.length} 条；victor → ${byV.status}`);

  // ---- 场景 6（Codex）----
  if (!CODEX) record('6d', 'B-bot 用 Codex 再跑一遍', '不适用', '本机没有 codex 命令行');
  else {
    await mtr(['sync'], dirs.homeC, dirs.repoC);
    const flags = readFileSync(join(dirs.repoC, '.matriarch', 'codex-flags.txt'), 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#')).flatMap(shellWords);
    const cRun = await run([CODEX, 'exec', '--ephemeral', '-C', dirs.repoC, '-s', 'workspace-write', ...flags, '-c', `mcp_servers.matriarch.env={MATRIARCH_HOME="${dirs.homeC}"}`, TASK_B], { cwd: dirs.repoC, env: { MATRIARCH_HOME: dirs.homeC }, timeoutMs: 20 * 60_000, log: 'agent-b-codex.log' });
    const cFixed = testsPass(dirs.repoC);
    await mtr(['sync'], dirs.homeC, dirs.repoC);
    const readsC = (((await Bapi.get(`/reads?member=${Bbot.id}`)).body.reads ?? []) as any[]).filter((r) => r.tool === 'codex');
    const cInject = readsC.filter((r) => r.kind === 'inject');
    const cSearch = readsC.filter((r) => r.kind === 'search' || r.kind === 'get');
    const mcpBlocked = /requires approval/.test(cRun.stderr + cRun.stdout);
    record('6d', 'B-bot 用 Codex 再跑：hook 召回，且 MCP 工具可直接调用', cInject.length > 0 && !mcpBlocked ? '通过' : '失败',
      `exit ${cRun.code}；bun test 通过=${cFixed}；Codex hook 注入 ${cInject.length} 条${cInject.length ? `（${cInject.map((r) => r.reason).join('；')}）` : ''}；主动检索 ${cSearch.length} 条；MCP 被审批拦截=${mcpBlocked}\nstderr 尾部：${clip(cRun.stderr.slice(-600), 600)}`);
  }

  // ---- 场景 11：第二轮 审查 = codex-cli ----
  if (CODEX) {
    await admin.put('/models', { reviewer: { kind: 'codex-cli', binary: CODEX } });
    report.rounds.push('第二轮：生成 = Claude 命令行；审查 = Codex 命令行（经用户已配置的中转）');
    // 第二个坑：满 99 免运费，小计浮点累加为 98.99999999999999 → 仍收运费。先提交有坑的版本与测试，再提交修复（提交说明写清现象、试错与验证）
    writeFileSync(join(dirs.repoA, 'src', 'shipping.ts'), `import type { Item } from './cart';\n\n/** 运费：小计满 99 元免运费，否则 8 元。 */\nexport function shipping(items: Item[]): number {\n  const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);\n  return subtotal >= 99 ? 0 : 8;\n}\n`);
    writeFileSync(join(dirs.repoA, 'test', 'shipping.test.ts'), `import { expect, test } from 'bun:test';\nimport { shipping } from '../src/shipping';\n\nconst cases: [number[][], number][] = [[[[1.07, 1], [64.57, 1], [33.36, 1]], 0], [[[50, 1], [48.99, 1]], 8], [[[120, 1]], 0]];\n\ntest('满 99 免运费', () => {\n  for (const [rows, want] of cases) {\n    const got = shipping(rows.map(([price, qty]) => ({ name: 'x', price: price!, qty: qty! })));\n    if (got !== want) throw new Error(\`E_SHIPPING: expected shipping \${want} got \${got} for \${JSON.stringify(rows)}\`);\n  }\n  expect(true).toBe(true);\n});\n`);
    git(dirs.repoA, 'add', '-A');
    git(dirs.repoA, 'commit', '-qm', 'feat: 满 99 免运费');
    const shipFailsFirst = !testsPass(dirs.repoA);
    writeFileSync(join(dirs.repoA, 'src', 'shipping.ts'), `import type { Item } from './cart';\n\n/** 运费：小计满 99 元免运费，否则 8 元。按分（整数）比较，避免浮点累加误差。 */\nexport function shipping(items: Item[]): number {\n  const cents = items.reduce((s, i) => s + Math.round(i.price * 100) * i.qty, 0);\n  return cents >= 9900 ? 0 : 8;\n}\n`);
    git(dirs.repoA, 'add', '-A');
    git(dirs.repoA, 'commit', '-qm', [
      'fix(shipping): 小计正好 99.00 仍收 8 元运费（E_SHIPPING）',
      '',
      '现象：商品 1.07 + 64.57 + 33.36 合计应为 99.00 免运费，测试报 E_SHIPPING: expected shipping 0 got 8。',
      '原因：浮点累加得到 98.99999999999999，>= 99 判断失败。每个单价都只有两位小数，cart.total() 也早已按整数计算，但 shipping 里又单独写了一次浮点累加，所以只在特定价格组合下少约 1e-14；线上表现是偶发多收 8 元运费，很难复现。',
      '试过：subtotal >= 99 - 0.001 加容差 → 测试能过，但只是掩盖误差，阈值换成别的金额又会出错；toFixed(2) 后比较字符串 → 不可靠，已放弃。',
      '解决：每行先换算成整数分（Math.round(price * 100) * qty）累加，再与 9900 分比较。以后本项目里任何金额阈值判断（满减、包邮、优惠券门槛）都要先换成整数分再比较，不要对浮点小计做 >= 判断。',
      '验证：bun test 全部通过（test/shipping.test.ts 的 E_SHIPPING 用例与 test/cart.test.ts）。',
    ].join('\n'));
    const shipFixed = testsPass(dirs.repoA);
    const r2 = await mtr(['capture', '--commit', '--action', 'share'], dirs.homeA, dirs.repoA);
    writeFileSync(join(dirs.logs, 'capture-round2.log'), r2.stdout + r2.stderr);
    const reviewed = /待批准|已生效|审查未通过/.test(r2.stdout) && shipFailsFirst && shipFixed;
    record('11', '两种审查配置各跑一遍步骤 4（Claude 干净上下文 / Codex）', reviewed && m1?.review?.model ? '通过' : '失败', `第一轮审查：${m1?.review?.score ?? '-'} 分（${m1?.review?.model ?? '-'}）\n第二轮坑：修复前测试失败=${shipFailsFirst}，修复后通过=${shipFixed}\n第二轮（Codex 审查，命令行路径）：${clip(r2.stdout.trim().split('\n').slice(-3).join(' / '), 400)}`);
  } else record('11', '两种审查配置各跑一遍步骤 4', '不适用', '本机没有 codex 命令行，只跑了 Claude 审查');
} catch (err) {
  record('!', '脚本异常', '失败', err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err));
} finally {
  for (const p of procs) p.kill();
  await Promise.all(procs.map((p) => p.exited));
}

// ---- 自动化场景（同一二进制、fake 模型）：覆盖 5/7/8/9/10 中不依赖真实 Agent 的项 ----
const fake = Bun.spawnSync([join(BUN_DIR, 'bun'), 'test', 'tests/e2e/fake'], { cwd: ROOT, env: { ...baseEnv } });
const fakeOut = fake.stderr.toString() + fake.stdout.toString();
const fakeLines = fakeOut.split('\n').filter((l) => /^\((pass|fail)\)/.test(l)).map((l) => l.replace(/\s*\[[\d.]+m?s\]$/, ''));
const fakeVerdict = (n: string): Verdict => (fakeLines.some((l) => l.startsWith('(pass)') && l.includes(` ${n} `)) ? '通过' : '失败');
const fakeText = (n: string) => fakeLines.find((l) => l.includes(` ${n} `)) ?? '';
for (const n of ['5', '7', '8', '9', '10']) record(`${n}*`, fakeText(n).replace(/^\((pass|fail)\) /, ''), fakeVerdict(n), '自动化端到端（tests/e2e/fake，同一编译产物，fake 模型），本次运行结果');

// ---- 全局配置未被修改 ----
const after = outsideSnapshot();
const untouched = before.claudeSettings === after.claudeSettings && before.codexConfig === after.codexConfig && !after.matriarchHome;
record('10b', '全程没有改动用户的全局配置（~/.claude/settings.json、~/.codex/config.toml 未变，未创建 ~/.matriarch）', untouched ? '通过' : '失败',
  `~/.claude/settings.json ${before.claudeSettings === after.claudeSettings ? '未变' : '有变化'}；~/.codex/config.toml ${before.codexConfig === after.codexConfig ? '未变' : '有变化'}；~/.matriarch ${after.matriarchHome ? '存在' : '不存在'}`);

const outsideNotes = [
  `~/.claude.json：${before.claudeJson === after.claudeJson ? '未变' : '有变化（Claude Code 自身登记项目条目，用户已同意）'}`,
  `~/.claude/projects 下本次相关目录：${after.claudeProjects.filter((x) => !before.claudeProjects.includes(x)).join('、') || '无新增（--no-session-persistence 生效）'}`,
  `~/.codex/sessions 本次新增/修改文件：${after.codexSessions.length ? after.codexSessions.join('、') : '无（--ephemeral 生效）'}`,
];

// ---- 报告 ----
const date = new Date().toISOString().slice(0, 10);
const pass = results.filter((r) => r.verdict === '通过').length;
const fail = results.filter((r) => r.verdict === '失败').length;
const na = results.filter((r) => r.verdict === '不适用').length;
const md = `# Matriarch 一期端到端测试报告（${date}）

- 运行时间：${report.started} → ${new Date().toISOString()}
- 环境：Claude Code ${Bun.spawnSync([CLAUDE ?? 'true', '--version']).stdout.toString().trim() || '-'}；Codex ${CODEX ? Bun.spawnSync([CODEX, '--version']).stdout.toString().trim() : '无'}；Bun ${Bun.version}
- 产物：output/matriarch-server、output/matriarch（单文件可执行）
- 数据目录：temp/e2e-real/${stamp}/（服务端数据库、三个被测仓库、员工端配置，均在本项目内）
- 模型配置：
${report.rounds.map((r) => `  - ${r}`).join('\n')}
- 结果：通过 ${pass}，失败 ${fail}，不适用 ${na}

标注 * 的条目由同一编译产物的自动化端到端（fake 模型）验证，不消耗真实模型额度。

| # | 场景 | 结果 |
|---|---|---|
${results.map((r) => `| ${r.id} | ${r.item.replace(/\|/g, '/')} | ${r.verdict} |`).join('\n')}

## 证据

${results.map((r) => `### ${r.id} ${r.item}\n\n**${r.verdict}**\n\n\`\`\`\n${r.evidence}\n\`\`\``).join('\n\n')}

## 本项目以外的写入

${outsideNotes.map((x) => `- ${x}`).join('\n')}

## 日志

完整命令输出在 temp/e2e-real/${stamp}/logs/（不提交）。
`;
mkdirSync(join(ROOT, 'output', 'reports'), { recursive: true });
const reportFile = join(ROOT, 'output', 'reports', `${date}-phase1-e2e.md`);
writeFileSync(reportFile, md);
console.log(`\n报告：${reportFile}\n通过 ${pass}，失败 ${fail}，不适用 ${na}`);
process.exit(fail > 0 ? 1 : 0);
