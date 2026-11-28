/**
 * 端到端测试环境：编译后的二进制 + fake 模型。
 * 所有目录都在 temp/e2e/<时间戳>/ 下；子进程的 HOME 指向其中的空目录（用来断言没有写主目录）。
 * 只传必要的环境变量给子进程，不继承用户的密钥。
 */
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { Subprocess } from 'bun';

export const ROOT = resolve(import.meta.dir, '../../..');
export const SERVER_BIN = join(ROOT, 'output', 'matriarch-server');
export const CLIENT_BIN = join(ROOT, 'output', 'matriarch');
export const FAKE_MODELS = join(import.meta.dir, 'models');

export interface RunResult { code: number; stdout: string; stderr: string }
export interface RunOpts { cwd?: string; stdin?: string; env?: Record<string, string> }

export interface E2E {
  server: string;
  dirs: { root: string; data: string; repo: string; repoB: string; home: string; homeA: string; homeB: string; homeM: string; sessions: string };
  /** 运行员工端二进制（默认 cwd=repo、MATRIARCH_HOME 由 env 指定）。 */
  run(cmd: string[], env?: Record<string, string>, opts?: Omit<RunOpts, 'env'>): Promise<RunResult>;
  /** 启动长驻进程（mcp、ui），测试结束 stop() 统一关闭。 */
  spawn(cmd: string[], env: Record<string, string>, cwd?: string): Subprocess<'pipe', 'pipe', 'pipe'>;
  homeSnapshot(): string[];
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
  const p = s.port!;
  s.stop(true);
  return p;
}

/** 列出目录下所有文件（相对路径），用于"主目录无新增文件"的断言。 */
export function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}

export interface StartOpts {
  /** 额外传给服务端进程的环境变量（如 MATRIARCH_EMBED=fake、MATRIARCH_MAINTENANCE_INTERVAL_MS）。 */
  serverEnv?: Record<string, string>;
}

export async function startE2E(opts: StartOpts = {}): Promise<E2E> {
  for (const bin of [SERVER_BIN, CLIENT_BIN]) if (!existsSync(bin)) throw new Error(`缺少构建产物 ${bin}，先运行 bun run build`);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const root = join(ROOT, 'temp', 'e2e', stamp);
  const dirs = {
    root,
    data: join(root, 'data'),
    repo: join(root, 'repo-a'),
    repoB: join(root, 'repo-b'),
    home: join(root, 'home'),
    homeA: join(root, 'home-a'),
    homeB: join(root, 'home-b'),
    homeM: join(root, 'home-m'),
    sessions: join(root, 'claude-sessions'),
  };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });

  const baseEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: dirs.home,
    LANG: 'en_US.UTF-8',
    // 与测试进程（bun test 固定 UTC）同一时区：到点判断（定时复审的小时、简报的星期与小时）按服务端本地时间
    TZ: process.env.TZ ?? 'UTC',
    TMPDIR: join(root, 'tmp'),
    GIT_CONFIG_NOSYSTEM: '1',
    // 防止 git 在未初始化的目录里向上找到本项目自己的仓库
    GIT_CEILING_DIRECTORIES: root,
    GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.com', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.com',
    MATRIARCH_CLAUDE_SESSIONS: dirs.sessions,
    MATRIARCH_CODEX_SESSIONS: join(root, 'codex-sessions'),
  };
  mkdirSync(baseEnv.TMPDIR, { recursive: true });

  const port = await freePort();
  const server = `http://127.0.0.1:${port}`;
  const procs: Subprocess[] = [];
  const serverProc = Bun.spawn([SERVER_BIN], {
    cwd: root,
    env: { ...baseEnv, MATRIARCH_DATA: dirs.data, MATRIARCH_PORT: String(port), MATRIARCH_PUBLIC_URL: server, MATRIARCH_FAKE_MODELS: FAKE_MODELS, ...opts.serverEnv },
    // 写到文件而不是不读的管道：管道写满（约 64 KB）会让服务端阻塞；日志留在 temp/e2e/<时间戳>/ 便于排查
    stdout: Bun.file(join(root, 'server.log')),
    stderr: Bun.file(join(root, 'server.err.log')),
  });
  procs.push(serverProc);
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(`${server}/api/v1/me`);
      if (r.status === 401) break;
    } catch {
      // 还没起来
    }
    if (i > 100) throw new Error('服务端没有启动');
    await Bun.sleep(100);
  }

  const run: E2E['run'] = async (cmd, env = {}, opts = {}) => {
    const p = Bun.spawn([CLIENT_BIN, ...cmd], {
      cwd: opts.cwd ?? dirs.repo,
      env: { ...baseEnv, ...env },
      stdin: opts.stdin === undefined ? 'ignore' : new TextEncoder().encode(opts.stdin),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, stdout, stderr };
  };

  const spawn: E2E['spawn'] = (cmd, env, cwd) => {
    const p = Bun.spawn([CLIENT_BIN, ...cmd], { cwd: cwd ?? dirs.repo, env: { ...baseEnv, ...env }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
    procs.push(p);
    return p;
  };

  return {
    server,
    dirs,
    run,
    spawn,
    homeSnapshot: () => listFiles(dirs.home),
    async stop() {
      for (const p of procs) p.kill();
      await Promise.all(procs.map((p) => p.exited));
    },
  };
}

/** 最小 MCP stdio 客户端（换行分隔 JSON-RPC）。 */
export class McpClient {
  private buf = '';
  private nextId = 1;
  private waiters = new Map<number, (msg: any) => void>();

  constructor(private readonly proc: Subprocess<'pipe', 'pipe', 'pipe'>) {
    (async () => {
      const reader = proc.stdout.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = this.buf.indexOf('\n')) !== -1) {
          const line = this.buf.slice(0, nl).trim();
          this.buf = this.buf.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (typeof msg.id === 'number') this.waiters.get(msg.id)?.(msg);
          } catch {
            // 非 JSON 行忽略
          }
        }
      }
    })();
  }

  private request(method: string, params: unknown): Promise<any> {
    const id = this.nextId++;
    const p = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP ${method} 超时`)), 15_000);
      this.waiters.set(id, (msg) => {
        clearTimeout(timer);
        this.waiters.delete(id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      });
    });
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    this.proc.stdin.flush();
    return p;
  }

  async init(): Promise<void> {
    await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    this.proc.stdin.flush();
  }

  async tools(): Promise<string[]> {
    return (await this.request('tools/list', {})).tools.map((t: { name: string }) => t.name);
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
    const r = await this.request('tools/call', { name, arguments: args });
    return { text: (r.content ?? []).map((c: { text?: string }) => c.text ?? '').join('\n'), isError: !!r.isError };
  }

  close(): void {
    this.proc.kill();
  }
}

/** 服务端 HTTP 客户端（带令牌）。 */
export function http(server: string, token = '') {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${server}/api/v1${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
  };
  return {
    get: (p: string) => call('GET', p),
    post: (p: string, b: unknown = {}) => call('POST', p, b),
    put: (p: string, b: unknown) => call('PUT', p, b),
    patch: (p: string, b: unknown) => call('PATCH', p, b),
    del: (p: string) => call('DELETE', p),
  };
}
