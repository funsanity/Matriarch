import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PLATFORM_KEYS, isWindowsKey, platformKeyFromUname } from '@matriarch/shared/platforms';
import { errorSh, installPs1, installSh, psQuote, shQuote, uninstallPs1, uninstallSh } from '../src/install/scripts';

const TEMP = join(import.meta.dir, '../../../temp');
mkdirSync(TEMP, { recursive: true });

function sh(args: string[], stdin?: string) {
  const p = Bun.spawnSync(['/bin/sh', ...args], { stdin: stdin === undefined ? 'ignore' : new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe' });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

test('shQuote：单引号包裹，内部单引号转成 \'\\\'\'；sh 回显原样', () => {
  for (const s of ["a'b", '$(id)', '`id`', 'a b', '$HOME', 'x\ny', '"q"', '\\n', '']) {
    expect(sh(['-c', `printf '%s' ${shQuote(s)}`]).out).toBe(s);
  }
});

test('psQuote：单引号字符串，单引号与弯引号成对转义', () => {
  expect(psQuote("a'b")).toBe("'a''b'");
  expect(psQuote('a’b')).toBe("'a’’b'");
  expect(psQuote('$env:X')).toBe("'$env:X'");
});

test('install.sh / uninstall.sh 是合法的 POSIX sh（sh -n）', () => {
  const dir = mkdtempSync(join(TEMP, 'install-sh-syntax-'));
  const files = {
    'a.sh': installSh({ serverUrl: 'http://srv:8741', name: 'alice' }),
    'b.sh': installSh({ serverUrl: "http://x/'$(touch pwned)'", name: null }),
    'c.sh': uninstallSh(),
  };
  for (const [f, text] of Object.entries(files)) {
    writeFileSync(join(dir, f), text);
    const r = sh(['-n', join(dir, f)]);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    if (existsSync('/bin/dash')) expect(Bun.spawnSync(['/bin/dash', '-n', join(dir, f)]).exitCode).toBe(0);
    expect(text.startsWith('#!/bin/sh\n')).toBe(true);
    expect(text).not.toContain('\r');
  }
  // 不使用 bash 扩展
  for (const bashism of ['[[', 'function ', 'local ', '$(<', '<<<', 'pipefail', '${BASH']) expect(files['a.sh']).not.toContain(bashism);
});

test('install.sh 写入的地址与账号经过 shell 转义', () => {
  const evil = "http://x/'$(touch pwned)'";
  const text = installSh({ serverUrl: evil, name: 'bob@corp.com' });
  expect(text).toContain(`MATRIARCH_SERVER=${shQuote(evil)}`);
  expect(text).toContain(`MATRIARCH_NAME='bob@corp.com'`);
  expect(installSh({ serverUrl: 'http://s', name: null })).toContain(`MATRIARCH_NAME=''`);
  expect(() => installSh({ serverUrl: 'http://s', name: 'a b' })).toThrow();
});

/** 取出脚本里的 detect_platform 函数，用 sh 直接调用。 */
function detectWithSh(sysname: string, machine: string): string | null {
  const text = installSh({ serverUrl: 'http://s', name: null });
  const fn = text.slice(text.indexOf('detect_platform() {'), text.indexOf('# detect_platform end'));
  expect(fn.length).toBeGreaterThan(20);
  const r = sh(['-c', `${fn}\ndetect_platform "$1" "$2"`, 'sh', sysname, machine]);
  return r.code === 0 && r.out ? r.out : null;
}

test('sh 里的 uname 映射与 platformKeyFromUname 一致，且只产出非 Windows 的 PLATFORM_KEYS', () => {
  const systems = ['Darwin', 'darwin', 'DARWIN', 'Linux', 'linux', 'FreeBSD', 'MINGW64_NT-10.0-19045', 'CYGWIN_NT-10.0', 'SunOS', ''];
  const machines = ['x86_64', 'amd64', 'AMD64', 'X86_64', 'arm64', 'aarch64', 'ARM64', 'i686', 'armv7l', 'ppc64le', 'riscv64', ''];
  const produced = new Set<string>();
  for (const s of systems)
    for (const m of machines) {
      const got = detectWithSh(s, m);
      expect([s, m, got]).toEqual([s, m, platformKeyFromUname(s, m)]);
      if (got) produced.add(got);
    }
  expect([...produced].sort()).toEqual(PLATFORM_KEYS.filter((k) => !isWindowsKey(k)).sort());
});

test('install.sh 关键步骤：curl 优先、wget 兜底、chmod、self-install、/dev/tty 守卫、清理临时目录', () => {
  const t = installSh({ serverUrl: 'http://srv:8741', name: 'alice' });
  expect(t).toContain('command -v curl');
  expect(t).toContain('command -v wget');
  expect(t).toContain('chmod +x');
  expect(t).toContain('self-install --server "$MATRIARCH_SERVER"');
  expect(t).toContain('--name "$MATRIARCH_NAME"');
  expect(t).toContain('(exec <"$tty") 2>/dev/null');
  expect(t).toContain("trap 'rm -rf \"$tmpdir\"' EXIT");
  expect(t).toMatch(/\nmain "\$@"\n$/); // 整个脚本包在函数里，最后一行才执行（curl | sh 读到一半不会执行半截脚本）
});

test('install.ps1：PowerShell 5.1 写法，按 PROCESSOR_ARCHITECTURE 选择，ARM64 用 x64（仿真），下载到 TEMP 后运行并清理', () => {
  const t = installPs1({ serverUrl: "http://srv:8741/a'b", name: 'alice' });
  expect(t).toContain(`$server = 'http://srv:8741/a''b'`);
  expect(t).toContain(`$name = 'alice'`);
  expect(t).toContain('$env:PROCESSOR_ARCHITECTURE');
  expect(t).toContain('$env:PROCESSOR_ARCHITEW6432');
  expect(t).toContain("'AMD64'");
  expect(t).toContain("'ARM64'");
  expect(t).toContain('仿真');
  expect(t).toContain('Invoke-WebRequest -UseBasicParsing');
  expect(t).toContain('$env:TEMP');
  expect(t).toContain("'matriarch-windows-x64.exe'");
  expect(t).toContain("& $tmp @cliArgs");
  expect(t).toContain("@('self-install', '--server', $server)");
  expect(t).toContain("@('--name', $name)");
  expect(t).toMatch(/finally\s*\{[^}]*Remove-Item/);
  expect(t).toContain('Tls12');
  // irm | iex 在调用者的会话里执行：不能 exit（会关掉员工的 PowerShell 窗口），也不能改调用者的 $ErrorActionPreference
  expect(t).not.toMatch(/\bexit\b/i);
  expect(t).toMatch(/^& \{$/m);
  // 不用 PowerShell 7 才有的语法
  for (const ps7 of ['??', '?.', '&&', '||', '-Parallel']) expect(t).not.toContain(ps7);
  expect(installPs1({ serverUrl: 'http://s', name: null })).toContain(`$name = ''`);
  expect(() => installPs1({ serverUrl: 'http://s', name: "a'b" })).toThrow();
});

test('uninstall.ps1 / uninstall.sh：找已安装的 matriarch 并调用 self-uninstall，找不到时中文提示', () => {
  const ps = uninstallPs1();
  expect(ps).toContain('Get-Command matriarch');
  expect(ps).toContain('$env:APPDATA');
  expect(ps).toContain('self-uninstall');
  expect(ps).not.toMatch(/\bexit\b/i);
  expect(ps).toMatch(/没有找到/);
  const s = uninstallSh();
  expect(s).toContain('command -v matriarch');
  expect(s).toContain('${MATRIARCH_HOME:-$HOME/.matriarch}/bin/matriarch');
  expect(s).toContain('self-uninstall "$@"');
  expect(s).toMatch(/没有找到/);
});

test('sh 脚本里变量后面紧跟中文时必须写成 ${var}：bash 会把多字节字符当成变量名的一部分（下载提示曾显示乱码）', () => {
  for (const text of [installSh({ serverUrl: 'http://srv:8741', name: 'alice' }), uninstallSh(), errorSh('出错了')]) {
    const bad = text.split('\n').filter((l) => /(?<!\\)\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/.test(l));
    expect(bad).toEqual([]);
  }
  // 真实运行：key 后面紧跟全角括号仍能正确展开
  const p = Bun.spawnSync(['sh', '-c', `${installSh({ serverUrl: 'http://srv:8741', name: null }).split('\nmain()')[0]}\nkey=darwin-arm64; say "下载员工端（\${key}）…"`]);
  expect(p.stdout.toString() + p.stderr.toString()).toContain('下载员工端（darwin-arm64）…');
});

test('没有终端时：设置了 MATRIARCH_PASSWORD 就不再提示“没有可用的终端”', () => {
  const head = installSh({ serverUrl: 'http://srv:8741', name: null }).split('\nmain()')[0];
  const script = installSh({ serverUrl: 'http://srv:8741', name: null });
  const block = script.slice(script.indexOf('  tty=${MATRIARCH_INSTALL_TTY'), script.indexOf('  fi', script.indexOf('  tty=${MATRIARCH_INSTALL_TTY')) + 4);
  const run = (pw: string) => {
    const p = Bun.spawnSync(['sh', '-c', `${head}\nMATRIARCH_INSTALL_TTY=/nonexistent/tty\n${pw}\n${block.replace(/"\$tmp"[^<]*</g, 'true <')}`]);
    return p.stdout.toString() + p.stderr.toString();
  };
  expect(run('unset MATRIARCH_PASSWORD')).toContain('没有可用的终端');
  expect(run('export MATRIARCH_PASSWORD=x')).not.toContain('没有可用的终端');
});
