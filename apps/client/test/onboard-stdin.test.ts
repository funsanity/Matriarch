import { afterEach, beforeEach, expect, test } from 'bun:test';
import { closeSync, mkdirSync, openSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

// 真实子进程：stdin 为 /dev/null（install.sh 没有终端时的兜底、Claude Code 的 Bash 工具、ssh 'curl … | sh'、CI）
const root = resolve('temp/client-tests/onboard-stdin');
const cli = resolve(import.meta.dir, '../src/cli.ts');
beforeEach(() => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'fake-home'), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function runNoTty(args: string[]): Promise<{ code: number | null; out: string; ms: number; killed: boolean }> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: join(root, 'fake-home'), SHELL: '/bin/sh', MATRIARCH_HOME: join(root, 'home') };
  delete env.MATRIARCH_PASSWORD;
  const devnull = openSync('/dev/null', 'r');
  const started = Date.now();
  const p = Bun.spawn([process.execPath, cli, ...args], { cwd: root, env, stdin: devnull, stdout: 'pipe', stderr: 'pipe' });
  closeSync(devnull);
  let killed = false;
  const timer = setTimeout(() => {
    killed = true;
    p.kill();
  }, 8000);
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { code: killed ? null : code, out: stdout + stderr, ms: Date.now() - started, killed };
}

test('stdin 为 /dev/null 且没有 MATRIARCH_PASSWORD：setup 立即失败并说明在同一条命令里设置 MATRIARCH_PASSWORD（不挂起）', async () => {
  const r = await runNoTty(['setup', '--server', 'http://127.0.0.1:9', '--name', 'alice']);
  expect(r.killed).toBe(false);
  expect(r.code).not.toBe(0);
  expect(r.out).toContain('MATRIARCH_PASSWORD');
  expect(r.out).toContain('curl -fsSL "http://127.0.0.1:9/install.sh" | MATRIARCH_PASSWORD=');
  expect(r.out).toContain('终端');
}, 15000);

test('stdin 为 /dev/null 且没有 MATRIARCH_PASSWORD：login 立即失败（不挂起）', async () => {
  const r = await runNoTty(['login', '--server', 'http://127.0.0.1:9', '--name', 'alice']);
  expect(r.killed).toBe(false);
  expect(r.code).not.toBe(0);
  expect(r.out).toContain('MATRIARCH_PASSWORD');
}, 15000);
