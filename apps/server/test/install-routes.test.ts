import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLATFORM_KEYS, clientFileName, platformKey } from '@matriarch/shared/platforms';
import { VERSION } from '@matriarch/shared/version';
import { createApp, type AppDeps } from '../src/app';
import { openDb } from '../src/db/index';
import { seed } from '../src/db/seed';
import { resolveClientsDir, scriptServerUrl } from '../src/install/routes';
import { serveOptions } from '../src/web';

const TEMP = join(import.meta.dir, '../../../temp');
mkdirSync(TEMP, { recursive: true });
let root: string;
let clients: string;

beforeAll(() => {
  root = mkdtempSync(join(TEMP, 'install-routes-'));
  clients = join(root, 'clients');
  mkdirSync(clients);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function app(extra: Partial<AppDeps> = {}) {
  const db = openDb(':memory:');
  seed(db);
  return createApp({ db, now: () => new Date(), publicUrl: '', clientsDir: clients, ...extra });
}

// ── 地址解析与员工端目录 ──

test('脚本里的服务端地址：publicUrl 优先；默认 localhost 而请求来自别的主机时用请求的 origin', () => {
  const req = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });
  expect(scriptServerUrl('http://10.0.0.5:8741/', req('http://localhost:8741/install.sh'))).toBe('http://10.0.0.5:8741');
  expect(scriptServerUrl('https://mem.corp.com', req('http://10.0.0.5:8741/install.sh'))).toBe('https://mem.corp.com');
  expect(scriptServerUrl('http://localhost:8741', req('http://192.168.1.10:8741/install.sh'))).toBe('http://192.168.1.10:8741');
  expect(scriptServerUrl('http://127.0.0.1:8741', req('http://srv.lan:8741/install.sh'))).toBe('http://srv.lan:8741');
  expect(scriptServerUrl('http://localhost:8741', req('http://127.0.0.1:9999/install.sh'))).toBe('http://localhost:8741');
  expect(scriptServerUrl('', req('http://srv.lan:8741/install.sh'))).toBe('http://srv.lan:8741');
  // 反向代理：只在回退到请求地址时采用 X-Forwarded-Proto/Host，且值必须合规
  expect(scriptServerUrl('http://localhost:8741', req('http://127.0.0.1:8741/install.sh', { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'mem.corp.com' }))).toBe('https://mem.corp.com');
  expect(scriptServerUrl('http://localhost:8741', req('http://srv.lan:8741/x', { 'x-forwarded-proto': 'javascript', 'x-forwarded-host': "evil'$(id)" }))).toBe('http://srv.lan:8741');
  expect(scriptServerUrl('https://mem.corp.com', req('http://srv.lan:8741/x', { 'x-forwarded-host': 'evil.com' }))).toBe('https://mem.corp.com');
});

test('员工端目录：MATRIARCH_CLIENTS_DIR → 可执行文件旁的 clients/；从 bun 源码运行且未设置时为 null', () => {
  expect(resolveClientsDir({ MATRIARCH_CLIENTS_DIR: '/x/clients' }, '/opt/m/matriarch-server')).toBe('/x/clients');
  expect(resolveClientsDir({}, '/opt/m/matriarch-server')).toBe('/opt/m/clients');
  expect(resolveClientsDir({}, 'C:\\m\\matriarch-server.exe')).toMatch(/clients$/);
  expect(resolveClientsDir({}, '/repo/temp/tools/bun/bun')).toBeNull();
  expect(resolveClientsDir({}, 'C:\\bun\\bun.exe')).toBeNull();
});

// ── HTTP ──

test('install.sh / install.ps1：无需登录，纯文本 UTF-8、不缓存，写入地址与账号', async () => {
  const a = app({ publicUrl: 'http://10.0.0.5:8741' });
  const sh = await a.request('http://localhost:8741/install.sh?name=alice');
  expect(sh.status).toBe(200);
  expect(sh.headers.get('content-type')).toBe('text/plain; charset=utf-8');
  expect(sh.headers.get('cache-control')).toBe('no-store');
  const text = await sh.text();
  expect(text).toContain("MATRIARCH_SERVER='http://10.0.0.5:8741'");
  expect(text).toContain("MATRIARCH_NAME='alice'");
  const ps = await a.request('http://localhost:8741/install.ps1');
  expect(ps.status).toBe(200);
  expect(ps.headers.get('content-type')).toBe('text/plain; charset=utf-8');
  const pt = await ps.text();
  expect(pt).toContain("$server = 'http://10.0.0.5:8741'");
  expect(pt).toContain("$name = ''");
  for (const p of ['/uninstall.sh', '/uninstall.ps1']) {
    const r = await a.request(`http://localhost:8741${p}`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('self-uninstall');
  }
});

test('账号名不合规 → 400，返回的仍是只会报错退出的脚本', async () => {
  const a = app();
  for (const bad of ['a%20b', '%E5%BC%A0%E4%B8%89', "a'b", 'x'.repeat(65), 'a;id']) {
    const r = await a.request(`http://srv/install.sh?name=${bad}`);
    expect(r.status).toBe(400);
    const t = await r.text();
    expect(t).toContain('账号名');
    expect(t).toContain('exit 1');
    expect(t).not.toContain('self-install');
    const p = await a.request(`http://srv/install.ps1?name=${bad}`);
    expect(p.status).toBe(400);
    expect(await p.text()).not.toContain('self-install');
  }
  // 空 name 视为不预填
  expect((await a.request('http://srv/install.sh?name=')).status).toBe(200);
});

test('下载：只允许 clientFileName 白名单；流式返回文件，带长度与下载文件名；没构建 → 404 CLIENT_NOT_BUILT', async () => {
  writeFileSync(join(clients, 'matriarch-linux-x64'), 'ELF-fake-binary');
  writeFileSync(join(clients, 'secret.txt'), 'nope');
  const a = app();
  const r = await a.request('http://srv/downloads/matriarch-linux-x64');
  expect(r.status).toBe(200);
  expect(r.headers.get('content-type')).toBe('application/octet-stream');
  expect(r.headers.get('content-length')).toBe(String('ELF-fake-binary'.length));
  expect(r.headers.get('content-disposition')).toBe('attachment; filename="matriarch-linux-x64"');
  expect(await r.text()).toBe('ELF-fake-binary');
  const missing = await a.request('http://srv/downloads/matriarch-windows-x64.exe');
  expect(missing.status).toBe(404);
  expect((await missing.json()).error.code).toBe('CLIENT_NOT_BUILT');
  for (const bad of ['secret.txt', '..%2Fclients%2Fsecret.txt', 'matriarch-linux-x64.exe', 'matriarch-freebsd-x64']) {
    const x = await a.request(`http://srv/downloads/${bad}`);
    expect(x.status).toBe(404);
    expect(await x.text()).not.toContain('nope');
  }
  rmSync(join(clients, 'secret.txt'));
  rmSync(join(clients, 'matriarch-linux-x64'));
});

test('下载：服务端没有员工端目录（从源码运行）→ 404 CLIENT_NOT_BUILT', async () => {
  const r = await app({ clientsDir: null }).request('http://srv/downloads/matriarch-linux-x64');
  expect(r.status).toBe(404);
  expect((await r.json()).error.code).toBe('CLIENT_NOT_BUILT');
});

test('install-info：无需登录；版本、地址、各平台是否可用与大小、两条命令；不泄露目录路径', async () => {
  writeFileSync(join(clients, 'matriarch-darwin-arm64'), '1234567');
  const a = app({ publicUrl: 'http://localhost:8741' });
  const r = await a.request('http://192.168.1.10:8741/api/v1/install-info');
  expect(r.status).toBe(200);
  const body = await r.json();
  expect(body.version).toBe(VERSION);
  expect(body.serverUrl).toBe('http://192.168.1.10:8741');
  expect(body.platforms.map((p: any) => p.key)).toEqual([...PLATFORM_KEYS]);
  expect(body.platforms.find((p: any) => p.key === 'darwin-arm64')).toEqual({ key: 'darwin-arm64', file: 'matriarch-darwin-arm64', available: true, size: 7 });
  expect(body.platforms.find((p: any) => p.key === 'windows-x64')).toEqual({ key: 'windows-x64', file: 'matriarch-windows-x64.exe', available: false, size: null });
  expect(body.commands).toEqual({
    unix: 'curl -fsSL "http://192.168.1.10:8741/install.sh" | sh',
    windows: 'irm "http://192.168.1.10:8741/install.ps1" | iex',
  });
  expect(JSON.stringify(body)).not.toContain(clients);
  rmSync(join(clients, 'matriarch-darwin-arm64'));
  const none = await app({ clientsDir: null }).request('http://srv/api/v1/install-info');
  expect((await none.json()).platforms.every((p: any) => p.available === false)).toBe(true);
});

// ── 真实运行 install.sh（Bun.serve + 假员工端） ──

let server: ReturnType<typeof Bun.serve> | null = null;
afterEach(() => {
  server?.stop(true);
  server = null;
});

/** 假员工端：记录自己的路径、参数、stdin 与环境，然后按 FAKE_EXIT 退出。 */
const FAKE_CLIENT = `#!/bin/sh
{
  printf 'self=%s\\n' "$0"
  for a in "$@"; do printf 'arg=%s\\n' "$a"; done
  printf 'stdin=%s\\n' "$(cat)"
  printf 'pw=%s\\n' "\${MATRIARCH_PASSWORD:-}"
} > "$MATRIARCH_TEST_RECORD"
exit "\${FAKE_EXIT:-0}"
`;

function setupRun(files: string[]) {
  const dir = mkdtempSync(join(root, 'run-'));
  const cdir = join(dir, 'clients');
  const tmp = join(dir, 'tmp');
  const home = join(dir, 'home');
  const fakebin = join(dir, 'fakebin');
  for (const d of [cdir, tmp, home, fakebin]) mkdirSync(d);
  for (const f of files) {
    writeFileSync(join(cdir, f), FAKE_CLIENT);
    chmodSync(join(cdir, f), 0o644); // 下载后由脚本 chmod +x
  }
  writeFileSync(join(fakebin, 'uname'), '#!/bin/sh\ncase "$1" in -s) printf "%s\\n" "$FAKE_UNAME_S" ;; -m) printf "%s\\n" "$FAKE_UNAME_M" ;; esac\n');
  chmodSync(join(fakebin, 'uname'), 0o755);
  const a = app({ publicUrl: '', clientsDir: cdir });
  server = Bun.serve({ port: 0, ...serveOptions(a, false) });
  const base = `http://127.0.0.1:${server.port}`;
  const record = join(dir, 'record.txt');
  const env = (extra: Record<string, string> = {}) => ({ PATH: '/usr/bin:/bin', HOME: home, TMPDIR: tmp, MATRIARCH_TEST_RECORD: record, MATRIARCH_INSTALL_TTY: join(dir, 'no-tty'), ...extra });
  const read = () => {
    const lines = readFileSync(record, 'utf8').trimEnd().split('\n');
    return { self: lines.find((l) => l.startsWith('self='))!.slice(5), args: lines.filter((l) => l.startsWith('arg=')).map((l) => l.slice(4)), stdin: lines.find((l) => l.startsWith('stdin='))!.slice(6), pw: lines.find((l) => l.startsWith('pw='))!.slice(3) };
  };
  return { dir, base, tmp, fakebin, record, env, read };
}

async function runScript(script: string, env: Record<string, string>, args: string[] = [], shell = '/bin/sh') {
  const p = Bun.spawn([shell, '-s', '--', ...args], { stdin: new TextEncoder().encode(script), stdout: 'pipe', stderr: 'pipe', env });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

test('真实 curl | sh：按本机 uname 下载对应员工端，chmod 后运行 self-install --server --name，清理临时目录', async () => {
  const host = platformKey(process.platform, process.arch);
  if (!host || host.startsWith('windows')) return;
  const r = setupRun([clientFileName(host)]);
  const p = Bun.spawn(['/bin/sh', '-c', 'curl -fsSL "$U" | sh'], { stdout: 'pipe', stderr: 'pipe', env: r.env({ U: `${r.base}/install.sh?name=alice`, MATRIARCH_PASSWORD: 'pw-from-env' }) });
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  expect(err).toContain(`正在从 ${r.base} 下载员工端（${host}）`);
  expect(code).toBe(0);
  const rec = r.read();
  expect(rec.args).toEqual(['self-install', '--server', r.base, '--name', 'alice']);
  expect(rec.self.startsWith(r.tmp)).toBe(true);
  expect(rec.self.endsWith(`/${clientFileName(host)}`)).toBe(true);
  expect(rec.pw).toBe('pw-from-env'); // 环境变量传给员工端
  expect(rec.stdin).toBe(''); // 没有终端：stdin 接 /dev/null，不会读到脚本剩余内容
  expect(err).not.toContain('没有可用的终端'); // 已经提供了密码，不再提示
  expect(existsSync(rec.self)).toBe(false);
  expect(readdirSync(r.tmp)).toEqual([]);
}, 30000);

test('有终端时 stdin 接终端（用普通文件代替 /dev/tty）；额外参数透传；员工端失败时退出码透传并清理', async () => {
  const r = setupRun(['matriarch-linux-arm64']);
  const script = await (await fetch(`${r.base}/install.sh`)).text();
  const tty = join(r.dir, 'fake-tty');
  writeFileSync(tty, 'typed-password');
  const env = r.env({ PATH: `${r.fakebin}:/usr/bin:/bin`, FAKE_UNAME_S: 'Linux', FAKE_UNAME_M: 'aarch64', MATRIARCH_INSTALL_TTY: tty, FAKE_EXIT: '3' });
  const res = await runScript(script, env, ['--yes']);
  expect(res.code).toBe(3);
  expect(res.err).toContain('退出码 3');
  const rec = r.read();
  expect(rec.args).toEqual(['self-install', '--server', r.base, '--yes']);
  expect(rec.stdin).toBe('typed-password');
  expect(readdirSync(r.tmp)).toEqual([]);
}, 30000);

/** Debian / Ubuntu 的 /bin/sh 是 dash（比 bash 更严格的 POSIX sh）：同样的流程用 dash 再跑一遍。 */
test.skipIf(!existsSync('/bin/dash'))('dash 下同样可用：检测、下载、tty、清理', async () => {
  const r = setupRun(['matriarch-linux-x64']);
  const script = await (await fetch(`${r.base}/install.sh?name=a.b`)).text();
  const tty = join(r.dir, 'fake-tty');
  writeFileSync(tty, 'pw');
  const res = await runScript(script, r.env({ PATH: `${r.fakebin}:/usr/bin:/bin`, FAKE_UNAME_S: 'Linux', FAKE_UNAME_M: 'amd64', MATRIARCH_INSTALL_TTY: tty }), [], '/bin/dash');
  expect(res.err).not.toContain('安装失败');
  expect(res.code).toBe(0);
  expect(r.read()).toMatchObject({ args: ['self-install', '--server', r.base, '--name', 'a.b'], stdin: 'pw' });
  expect(readdirSync(r.tmp)).toEqual([]);
  const bad = await runScript(script, r.env({ PATH: `${r.fakebin}:/usr/bin:/bin`, FAKE_UNAME_S: 'SunOS', FAKE_UNAME_M: 'i86pc' }), [], '/bin/dash');
  expect(bad.code).toBe(1);
  expect(bad.err).toContain('不支持的系统或架构');
}, 30000);

test('不支持的系统 → 非零退出 + 中文提示，不下载', async () => {
  const r = setupRun([]);
  const script = await (await fetch(`${r.base}/install.sh`)).text();
  for (const [s, m] of [['FreeBSD', 'amd64'], ['Linux', 'armv7l'], ['MINGW64_NT-10.0', 'x86_64']]) {
    const res = await runScript(script, r.env({ PATH: `${r.fakebin}:/usr/bin:/bin`, FAKE_UNAME_S: s!, FAKE_UNAME_M: m! }));
    expect(res.code).not.toBe(0);
    expect(res.err).toContain('不支持的系统或架构');
    expect(res.err).toContain('install.ps1');
    expect(existsSync(r.record)).toBe(false);
  }
  expect(readdirSync(r.tmp)).toEqual([]);
}, 30000);

test('服务端没有该平台的员工端（404）→ 非零退出 + 中文提示，清理临时目录', async () => {
  const r = setupRun(['matriarch-darwin-arm64']);
  const script = await (await fetch(`${r.base}/install.sh?name=bob`)).text();
  const res = await runScript(script, r.env({ PATH: `${r.fakebin}:/usr/bin:/bin`, FAKE_UNAME_S: 'Linux', FAKE_UNAME_M: 'x86_64' }));
  expect(res.code).toBe(1);
  expect(res.err).toContain('服务端安装包里没有 linux-x64 平台的员工端程序');
  expect(existsSync(r.record)).toBe(false);
  expect(readdirSync(r.tmp)).toEqual([]);
}, 30000);

test('没有 curl 时用 wget 下载', async () => {
  const r = setupRun(['matriarch-darwin-x64']);
  const script = await (await fetch(`${r.base}/install.sh`)).text();
  // 只放脚本用到的工具（不含 curl），wget 是假的：记录参数后用 /usr/bin/curl 下载
  const box = join(r.dir, 'box');
  mkdirSync(box);
  for (const [tool, from] of [['sh', '/bin/sh'], ['tr', '/usr/bin/tr'], ['mktemp', '/usr/bin/mktemp'], ['chmod', '/bin/chmod'], ['rm', '/bin/rm'], ['cat', '/bin/cat']] as const) symlinkSync(from, join(box, tool));
  const wgetLog = join(r.dir, 'wget.log');
  writeFileSync(join(r.fakebin, 'wget'), `#!/bin/sh\nprintf '%s\\n' "$*" > ${JSON.stringify(wgetLog)}\n[ "$1" = -q ] && [ "$2" = -O ] || exit 2\nexec /usr/bin/curl -fsS -o "$3" "$4"\n`);
  chmodSync(join(r.fakebin, 'wget'), 0o755);
  const res = await runScript(script, r.env({ PATH: `${r.fakebin}:${box}`, FAKE_UNAME_S: 'Darwin', FAKE_UNAME_M: 'x86_64' }));
  expect(res.err).not.toContain('安装失败');
  expect(res.code).toBe(0);
  expect(readFileSync(wgetLog, 'utf8')).toContain(`/downloads/matriarch-darwin-x64`);
  expect(r.read().args).toEqual(['self-install', '--server', r.base]);
  expect(readdirSync(r.tmp)).toEqual([]);
}, 30000);

test('uninstall.sh：调用已安装的 matriarch self-uninstall（参数透传）；找不到时中文提示并失败', async () => {
  const r = setupRun([]);
  const script = await (await fetch(`${r.base}/uninstall.sh`)).text();
  const mhome = join(r.dir, 'mhome');
  const none = await runScript(script, r.env({ MATRIARCH_HOME: mhome }));
  expect(none.code).toBe(1);
  expect(none.err).toContain('没有找到已安装的 matriarch');
  mkdirSync(join(mhome, 'bin'), { recursive: true });
  writeFileSync(join(mhome, 'bin', 'matriarch'), FAKE_CLIENT);
  chmodSync(join(mhome, 'bin', 'matriarch'), 0o755);
  const ok = await runScript(script, r.env({ MATRIARCH_HOME: mhome }), ['--purge']);
  expect(ok.code).toBe(0);
  expect(r.read().args).toEqual(['self-uninstall', '--purge']);
}, 30000);
