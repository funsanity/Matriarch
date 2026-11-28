/**
 * 真实端到端（二期起）共用的基础设施：隔离目录、子进程、外部写入监测、Agent 调用、报告。
 * 一期脚本 scripts/e2e-real.ts 保持原样，不依赖本文件。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Subprocess } from 'bun';
import { CLIENT_BIN, http, ROOT, SERVER_BIN } from '../tests/e2e/fake/setup';

export { CLIENT_BIN, http, ROOT, SERVER_BIN };
export const CLAUDE = Bun.which('claude');
export const CODEX = ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', Bun.which('codex') ?? ''].find((p) => p && existsSync(p)) ?? null;
/** 运行本脚本的 bun 所在目录（worktree 里没有 temp/tools/bun 也能用）。 */
export const BUN_DIR = dirname(process.execPath);
export const TEMPLATE = join(ROOT, 'tests', 'e2e', 'real', 'scenario-repo');
const HOME = homedir();

export type Verdict = '通过' | '失败' | '不适用';
export interface Result { id: string; item: string; verdict: Verdict; evidence: string }

/** 报告里不出现任何疑似密钥或令牌。 */
export const redact = (s: string) => s.replace(/(sk-[\w-]{8,}|mt_[\w-]{8,}|Bearer\s+\S+|"token"\s*:\s*"[^"]+")/g, '‹已隐去›').slice(0, 3000);
export const clip = (s: string, n = 600) => (s.length > n ? `${s.slice(0, n)}…` : s);

export async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
}

export function createRun(phase: string, dirNames: string[]) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const root = join(ROOT, 'temp', `e2e-real-${phase}`, stamp);
  const dirs: Record<string, string> = { data: join(root, 'data'), logs: join(root, 'logs') };
  for (const n of dirNames) dirs[n] = join(root, n);
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });

  const results: Result[] = [];
  const record = (id: string, item: string, verdict: Verdict, evidence: string) => {
    results.push({ id, item, verdict, evidence: redact(evidence) });
    console.log(`[${verdict}] ${id} ${item}`);
  };

  // 子进程环境：继承用户环境（CLI 需要它们自己的登录/中转配置，脚本不读取也不输出），去掉宿主会话变量
  const inherited: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith('MATRIARCH_') || ['CLAUDECODE', 'CLAUDE_PROJECT_DIR', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT'].includes(k)) continue;
    inherited[k] = v;
  }
  const baseEnv: Record<string, string> = {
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
    if (opts.log) writeFileSync(join(dirs.logs!, opts.log), `$ ${cmd.map((c) => (c.length > 200 ? `${c.slice(0, 200)}…` : c)).join(' ')}\n[exit ${code}]\n--- stdout\n${stdout}\n--- stderr\n${stderr}\n`);
    return { code, stdout, stderr };
  }
  const mtr = (args: string[], home: string, cwd: string, extra: Record<string, string> = {}, log?: string) =>
    run([CLIENT_BIN, ...args], { cwd, env: { MATRIARCH_HOME: home, ...extra }, timeoutMs: 15 * 60_000, log });
  const git = (cwd: string, ...args: string[]) => {
    if (!cwd.startsWith(root)) throw new Error('git 只在本次运行目录下执行');
    const p = Bun.spawnSync(['git', ...args], { cwd, env: baseEnv });
    return p.stdout.toString().trim();
  };
  const testsPass = (repo: string) => Bun.spawnSync([join(BUN_DIR, 'bun'), 'test'], { cwd: repo, env: baseEnv }).exitCode === 0;
  function newRepo(dir: string) {
    cpSync(TEMPLATE, dir, { recursive: true });
    writeFileSync(join(dir, '.gitignore'), '.matriarch.json\n.matriarch/\nnode_modules\n');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'init');
  }

  let server = '';
  let serverProc: Subprocess | null = null;
  async function startServer(env: Record<string, string>) {
    if (!server) server = `http://127.0.0.1:${await freePort()}`;
    const port = server.split(':').pop()!;
    serverProc = Bun.spawn([SERVER_BIN], {
      cwd: root,
      env: { ...baseEnv, MATRIARCH_DATA: dirs.data!, MATRIARCH_PORT: port, MATRIARCH_PUBLIC_URL: server, ...env },
      stdout: Bun.file(join(dirs.logs!, `server-${Date.now()}.log`)),
      stderr: Bun.file(join(dirs.logs!, `server-${Date.now()}.err.log`)),
    });
    procs.push(serverProc);
    for (let i = 0; i < 300; i++) {
      if ((await fetch(`${server}/api/v1/me`).catch(() => null))?.status === 401) return server;
      await Bun.sleep(100);
    }
    throw new Error('服务端没有启动');
  }
  async function stopServer() {
    if (!serverProc) return;
    serverProc.kill();
    await serverProc.exited;
    serverProc = null;
  }
  async function stopAll() {
    for (const p of procs) p.kill();
    await Promise.all(procs.map((p) => p.exited));
  }

  /** 等到条件成立或超时；返回最后一次的值。 */
  async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs: number, stepMs = 2000): Promise<T> {
    const end = Date.now() + timeoutMs;
    let v = await fn();
    while (!ok(v) && Date.now() < end) {
      await Bun.sleep(stepMs);
      v = await fn();
    }
    return v;
  }

  const CLAUDE_TOOLS = ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep', 'mcp__matriarch__search_memory', 'mcp__matriarch__get_memory', 'mcp__matriarch__feedback_memory', 'mcp__matriarch__capture_memory', 'mcp__matriarch__list_favorites'];
  async function runClaudeAgent(repo: string, home: string, prompt: string, log: string) {
    return run([CLAUDE!, '-p', '--no-session-persistence', '--setting-sources', 'project,local', '--strict-mcp-config', '--mcp-config', join(repo, '.mcp.json'), '--permission-mode', 'acceptEdits', '--allowedTools', ...CLAUDE_TOOLS, '--output-format', 'json', prompt], { cwd: repo, env: { MATRIARCH_HOME: home }, timeoutMs: 20 * 60_000, log });
  }

  return { root, stamp, dirs, results, record, baseEnv, run, mtr, git, testsPass, newRepo, startServer, stopServer, stopAll, waitFor, runClaudeAgent, get server() { return server; } };
}

// ---- 外部写入监测（只看文件名、大小、时间，不读内容） ----
export function outsideSnapshot(startedAt: number) {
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
export type OutsideSnapshot = ReturnType<typeof outsideSnapshot>;

export function outsideReport(before: OutsideSnapshot, after: OutsideSnapshot) {
  const untouched = before.claudeSettings === after.claudeSettings && before.codexConfig === after.codexConfig && !after.matriarchHome;
  const evidence = `~/.claude/settings.json ${before.claudeSettings === after.claudeSettings ? '未变' : '有变化'}；~/.codex/config.toml ${before.codexConfig === after.codexConfig ? '未变' : '有变化'}；~/.matriarch ${after.matriarchHome ? '存在' : '不存在'}`;
  const notes = [
    `~/.claude.json：${before.claudeJson === after.claudeJson ? '未变' : '有变化（Claude Code 自身登记项目条目，用户已同意）'}`,
    `~/.claude/projects 下本次相关目录：${after.claudeProjects.filter((x) => !before.claudeProjects.includes(x)).join('、') || '无新增（--no-session-persistence 生效）'}`,
    `~/.codex/sessions 本次新增/修改文件：${after.codexSessions.length ? after.codexSessions.join('、') : '无（--ephemeral 生效）'}`,
  ];
  return { untouched, evidence, notes };
}

/** 运行 fake 端到端，把带编号的用例转成报告条目（同一编译产物，不消耗真实额度）。 */
export function fakeE2E(files: string[], env: Record<string, string>) {
  const p = Bun.spawnSync([join(BUN_DIR, 'bun'), 'test', ...files], { cwd: ROOT, env });
  const out = p.stderr.toString() + p.stdout.toString();
  const lines = out.split('\n').filter((l) => /^\((pass|fail)\)/.test(l)).map((l) => l.replace(/\s*\[[\d.]+m?s\]$/, ''));
  return { lines, pass: lines.filter((l) => l.startsWith('(pass)')).length, fail: lines.filter((l) => l.startsWith('(fail)')).length };
}

export function writeReport(file: string, md: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, md);
}

export function reportMarkdown(title: string, meta: string[], results: Result[], outsideNotes: string[], logsDir: string) {
  const pass = results.filter((r) => r.verdict === '通过').length;
  const fail = results.filter((r) => r.verdict === '失败').length;
  const na = results.filter((r) => r.verdict === '不适用').length;
  const md = `# ${title}

${meta.map((m) => `- ${m}`).join('\n')}
- 结果：通过 ${pass}，失败 ${fail}，不适用 ${na}

| # | 场景 | 结果 |
|---|---|---|
${results.map((r) => `| ${r.id} | ${r.item.replace(/\|/g, '/')} | ${r.verdict} |`).join('\n')}

## 证据

${results.map((r) => `### ${r.id} ${r.item}\n\n**${r.verdict}**\n\n\`\`\`\n${r.evidence}\n\`\`\``).join('\n\n')}

## 本项目以外的写入

${outsideNotes.map((x) => `- ${x}`).join('\n')}

## 日志

完整命令输出在 ${logsDir.replace(`${ROOT}/`, '')}/（不提交）。
`;
  return { md, pass, fail, na };
}
