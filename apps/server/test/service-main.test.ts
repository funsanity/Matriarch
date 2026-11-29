import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { VERSION } from '@matriarch/shared/version';
import { parseServeArgs } from '../src/serve';

const MAIN = resolve(import.meta.dir, '../src/main.ts');
const tmpRoot = resolve(import.meta.dir, '../../../temp/test-service-main');
mkdirSync(tmpRoot, { recursive: true });

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

function cli(args: string[], env: Record<string, string> = {}) {
  const p = Bun.spawnSync([process.execPath, MAIN, ...args], { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

describe('parseServeArgs', () => {
  test('--config / --config= / --log / MATRIARCH_CONFIG', () => {
    expect(parseServeArgs(['serve', '--config', '/a/server.json'], {})).toEqual({ configFile: '/a/server.json' });
    expect(parseServeArgs(['--config=/b/server.json', '--log', '/b/x.log'], {})).toEqual({ configFile: '/b/server.json', logFile: '/b/x.log' });
    expect(parseServeArgs([], { MATRIARCH_CONFIG: '/c/server.json' })).toEqual({ configFile: '/c/server.json' });
    expect(parseServeArgs([], {})).toEqual({});
    expect(() => parseServeArgs(['--config'], {})).toThrow(/文件路径/);
    expect(() => parseServeArgs(['--wat'], {})).toThrow(/不认识/);
  });
});

describe('main.ts 分发', () => {
  test('help / version / 未知命令', () => {
    const h = cli(['help']);
    expect(h.code).toBe(0);
    expect(h.out).toContain('用法：matriarch-server');
    const v = cli(['version']);
    expect(v.code).toBe(0);
    expect(v.out.trim()).toBe(VERSION);
    const u = cli(['frobnicate']);
    expect(u.code).toBe(2);
    expect(u.err).toContain('未知命令');
  });

  test('status 找不到安装：退出码 1 并提示 --prefix', () => {
    const r = cli(['status', '--prefix', join(tmpRoot, 'nope')]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('--prefix');
  });

  test('serve --config：读 server.json、写 pid 文件、首次运行记录环境检查；SIGTERM 退出码 0 并删除 pid 文件', async () => {
    const dir = mkdtempSync(join(tmpRoot, 'serve-'));
    const port = await freePort();
    writeFileSync(join(dir, 'server.json'), JSON.stringify({ port, publicUrl: `http://127.0.0.1:${port}`, dataDir: 'data', env: { MATRIARCH_EMBED: 'off' } }));
    const env = { ...process.env } as Record<string, string>;
    for (const k of ['MATRIARCH_PORT', 'MATRIARCH_DATA', 'MATRIARCH_PUBLIC_URL', 'MATRIARCH_EMBED', 'MATRIARCH_CONFIG']) delete env[k];
    const logFile = join(dir, 'out.log');
    const proc = Bun.spawn([process.execPath, MAIN, 'serve', '--config', join(dir, 'server.json')], { env, stdout: Bun.file(logFile), stderr: 'pipe' });
    try {
      let up = false;
      for (let i = 0; i < 150 && !up; i++) {
        try {
          up = (await fetch(`http://127.0.0.1:${port}/api/v1/me`)).status === 401;
        } catch {
          await Bun.sleep(100);
        }
      }
      expect(up).toBe(true);
      expect(existsSync(join(dir, 'data', 'matriarch.sqlite'))).toBe(true);
      const pidFile = join(dir, 'logs', 'server.pid');
      expect(readFileSync(pidFile, 'utf8').trim()).toBe(String(proc.pid));
      // 首次运行的环境检查是异步打印的，稍等
      for (let i = 0; i < 30 && !readFileSync(logFile, 'utf8').includes('环境检查'); i++) await Bun.sleep(100);
      expect(readFileSync(logFile, 'utf8')).toContain('首次运行');
      proc.kill('SIGTERM');
      expect(await proc.exited).toBe(0);
      expect(existsSync(pidFile)).toBe(false);
    } finally {
      proc.kill('SIGKILL');
    }
  }, 30_000);
});
