import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../src/cli';
import { saveProfile } from '../src/config/profiles';
import { purgeRefusal } from '../src/onboard/self';
import type { Sys } from '../src/onboard/sys';
import { windowsCleanupCommand } from '../src/onboard/pathenv';
import { tempHome } from './local-helpers';

// self-uninstall 只删除 Matriarch 自己写的东西：MATRIARCH_HOME 指向 ~/.local、$HOME 或某个仓库时不能误删。
// 注意：所有“危险目录”都是 temp/ 下的假目录；根目录只测纯函数。
const t = tempHome('onboard-uninstall-safety');
const prevHome = process.env.HOME;
let fakeHome = '';
let sys: Partial<Sys> & { env: Record<string, string | undefined> };
let spawned: string[][] = [];

beforeEach(() => {
  t.setup();
  fakeHome = join(t.root, 'fake-home');
  mkdirSync(fakeHome, { recursive: true });
  process.env.HOME = fakeHome;
  spawned = [];
  sys = {
    env: { ...process.env, HOME: fakeHome, SHELL: '/bin/zsh', PATH: join(t.root, 'path-bin') },
    platform: 'darwin',
    hostname: 'laptop',
    execPath: process.execPath,
    run: (argv) => {
      spawned.push(argv);
      return { code: 0, stdout: '', stderr: '' };
    },
    spawnDetached: (argv) => void spawned.push(argv),
  };
});
afterEach(() => {
  process.env.HOME = prevHome;
  t.teardown();
});

async function run(argv: string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await main(argv, { cwd: t.repo, out: (l) => lines.push(l), err: (l) => lines.push(l), confirm: async () => true, interactive: false, sys });
  return { code, out: lines.join('\n') };
}

const put = (p: string, s = 'x') => {
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, s);
};

test('MATRIARCH_HOME=~/.local：普通卸载只删 bin/matriarch 与我们的残留，保留 ~/.local/bin 里的其他程序', async () => {
  const mh = join(fakeHome, '.local');
  process.env.MATRIARCH_HOME = mh;
  put(join(mh, 'bin', 'matriarch'));
  put(join(mh, 'bin', 'matriarch.new-123'));
  put(join(mh, 'bin', 'node'));
  put(join(mh, 'bin', 'pipx'));
  put(join(mh, 'share', 'thing'));
  const r = await run(['self-uninstall', '--yes']);
  expect(r.code).toBe(0);
  expect(readdirSync(join(mh, 'bin')).sort()).toEqual(['node', 'pipx']);
  expect(existsSync(join(mh, 'share', 'thing'))).toBe(true);
});

test('普通卸载：bin 里只有 matriarch 时连 bin 目录一起删除', async () => {
  put(join(process.env.MATRIARCH_HOME!, 'bin', 'matriarch'));
  saveProfile({ name: 'me', server: 'http://127.0.0.1:9', kind: 'human', memberId: 'U1', token: 'x' });
  const r = await run(['self-uninstall', '--yes']);
  expect(r.code).toBe(0);
  expect(existsSync(join(process.env.MATRIARCH_HOME!, 'bin'))).toBe(false);
  expect(existsSync(join(process.env.MATRIARCH_HOME!, 'config.json'))).toBe(true);
});

test('MATRIARCH_HOME=$HOME：--purge --yes 拒绝执行，主目录原样保留', async () => {
  process.env.MATRIARCH_HOME = fakeHome;
  put(join(fakeHome, 'Documents', 'thesis.md'));
  put(join(fakeHome, 'bin', 'matriarch'));
  put(join(fakeHome, 'cache', 'browser.db'));
  saveProfile({ name: 'me', server: 'http://127.0.0.1:9', kind: 'human', memberId: 'U1', token: 'x' });
  const r = await run(['self-uninstall', '--purge', '--yes']);
  expect(r.code).not.toBe(0);
  expect(r.out).toContain('主目录');
  expect(existsSync(join(fakeHome, 'Documents', 'thesis.md'))).toBe(true);
  expect(existsSync(join(fakeHome, 'cache', 'browser.db'))).toBe(true);
  expect(existsSync(join(fakeHome, 'config.json'))).toBe(true);
  expect(existsSync(join(fakeHome, 'bin', 'matriarch'))).toBe(true);
});

test('MATRIARCH_HOME 指向一个仓库（相当于在仓库里 MATRIARCH_HOME=.）：--purge 拒绝执行，仓库原样保留', async () => {
  const repo = join(t.root, 'some-repo');
  process.env.MATRIARCH_HOME = repo;
  put(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  put(join(repo, 'src', 'index.ts'));
  put(join(repo, 'cache', 'fixture.json'));
  put(join(repo, 'logs', 'keep.txt'));
  const r = await run(['self-uninstall', '--purge', '--yes']);
  expect(r.code).not.toBe(0);
  expect(r.out).toContain('拒绝执行 --purge');
  for (const f of ['.git/HEAD', 'src/index.ts', 'cache/fixture.json', 'logs/keep.txt']) expect(existsSync(join(repo, f))).toBe(true);
});

test('--purge 只删除 Matriarch 写的条目；目录里有其他文件时保留它们和目录', async () => {
  const mh = process.env.MATRIARCH_HOME!;
  saveProfile({ name: 'me', server: 'http://127.0.0.1:9', kind: 'human', memberId: 'U1', token: 'x' });
  for (const f of ['paused', 'installs.json', 'path.json', 'inbox.json', 'config.json.123.tmp', 'inbox.json.9.abc.tmp', 'bin/matriarch', 'bin/matriarch.new-5',
    'personal/game/a.json', 'cache/game/recall.json', 'queue/q.json', 'sessions/s.json', 'logs/rules.log']) put(join(mh, f));
  put(join(mh, 'my-notes.txt'));
  const r = await run(['self-uninstall', '--purge', '--yes']);
  expect(r.code).toBe(0);
  expect(readdirSync(mh)).toEqual(['my-notes.txt']);
  expect(r.out).toContain('my-notes.txt');
});

test('--purge：只有 Matriarch 的条目时删除整个数据目录', async () => {
  const mh = process.env.MATRIARCH_HOME!;
  saveProfile({ name: 'me', server: 'http://127.0.0.1:9', kind: 'human', memberId: 'U1', token: 'x' });
  put(join(mh, 'bin', 'matriarch'));
  put(join(mh, 'personal', 'game', 'a.json'));
  const r = await run(['self-uninstall', '--purge', '--yes']);
  expect(r.code).toBe(0);
  expect(existsSync(mh)).toBe(false);
});

test('purgeRefusal：拒绝文件系统根目录、用户主目录及其上级、Git 仓库、没有 config.json 且有陌生文件的目录', () => {
  expect(purgeRefusal('/', [fakeHome])).toContain('根目录');
  expect(purgeRefusal(fakeHome, [fakeHome])).toContain('主目录');
  expect(purgeRefusal(join(fakeHome, '..'), [fakeHome])).toContain('主目录');
  const repo = join(t.root, 'r');
  put(join(repo, '.git', 'HEAD'));
  expect(purgeRefusal(repo, [fakeHome])).toContain('Git');
  const other = join(t.root, 'o');
  put(join(other, 'README.md'));
  expect(purgeRefusal(other, [fakeHome])).toContain('不像 Matriarch 数据目录');
  const ok = join(t.root, 'm');
  put(join(ok, 'config.json'), '{"profiles":{}}');
  put(join(ok, 'README.md'));
  expect(purgeRefusal(ok, [fakeHome])).toBeNull();
  const layout = join(t.root, 'l');
  put(join(layout, 'personal', 'x.json'));
  expect(purgeRefusal(layout, [fakeHome])).toBeNull();
  expect(purgeRefusal(join(t.root, 'missing'), [fakeHome])).toBeNull();
});

test('Windows 模拟：运行中的 exe 由分离的 cmd 删除具体文件，只用不递归的 rmdir 删空目录', async () => {
  const mh = process.env.MATRIARCH_HOME!;
  sys.platform = 'win32';
  saveProfile({ name: 'me', server: 'http://127.0.0.1:9', kind: 'human', memberId: 'U1', token: 'x' });
  put(join(mh, 'bin', 'matriarch.exe'));
  put(join(mh, 'bin', 'matriarch.exe.old-1'));
  put(join(mh, 'personal', 'p.json'));
  sys.execPath = join(mh, 'bin', 'matriarch.exe');
  const r = await run(['self-uninstall', '--purge', '--yes']);
  expect(r.code).toBe(0);
  const cleanup = spawned.find((a) => a[0] === 'cmd')!;
  expect(cleanup[4]).toContain(`del /f /q "${join(mh, 'bin', 'matriarch.exe')}"`);
  expect(cleanup[4]).toContain(`rmdir "${join(mh, 'bin')}"`);
  expect(cleanup[4]).toContain(`rmdir "${mh}"`);
  expect(cleanup[4]).not.toContain('/s /q');
  // 其他文件当场删除；运行中的 exe 留给分离的 cmd
  expect(existsSync(join(mh, 'personal'))).toBe(false);
  expect(existsSync(join(mh, 'config.json'))).toBe(false);
  expect(existsSync(join(mh, 'bin', 'matriarch.exe.old-1'))).toBe(false);
  expect(existsSync(join(mh, 'bin', 'matriarch.exe'))).toBe(true);
  expect(windowsCleanupCommand('C:\\M\\bin\\matriarch.exe', ['C:\\M\\bin'])[4]).toBe('"ping -n 3 127.0.0.1 >nul & del /f /q "C:\\M\\bin\\matriarch.exe" & rmdir "C:\\M\\bin""');
});
