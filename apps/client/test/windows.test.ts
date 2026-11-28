import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Memory } from '@matriarch/shared/types';
import { lineNumberAt, splitLines } from '@matriarch/shared/portable';
import { checkEvidence } from '../src/check/evidence';
import { gitBinary, gitOut } from '../src/check/git';
import { matriarchHome } from '../src/config/home';
import { hookCommandLine } from '../src/install/rules';

/**
 * Windows 适配（三期 Task 8）：本轮不在 Windows 上测试（用户），用注入的 platform / path.win32 模拟。
 */

/** cmd.exe 把命令行交给 CreateProcess，参数按 CommandLineToArgvW 规则拆分（2008 之后的 MSVCRT 规则）。 */
function parseWindowsArgv(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === ' ' || line[i] === '\t') i++;
    if (i >= line.length) break;
    let arg = '';
    let quoted = false;
    for (; i < line.length; i++) {
      const c = line[i]!;
      if (c === '\\') {
        let n = 0;
        while (line[i + n] === '\\') n++;
        if (line[i + n] === '"') {
          arg += '\\'.repeat(Math.floor(n / 2));
          if (n % 2 === 1) {
            arg += '"';
            i += n;
          } else i += n - 1;
        } else {
          arg += '\\'.repeat(n);
          i += n - 1;
        }
      } else if (c === '"') quoted = !quoted;
      else if (!quoted && (c === ' ' || c === '\t')) break;
      else arg += c;
    }
    out.push(arg);
  }
  return out;
}

/** cmd.exe 自身的元字符：在引号外出现就会被 cmd 解释（重定向、管道、命令分隔、变量展开）。 */
function unquotedCmdMeta(line: string): string[] {
  const found: string[] = [];
  let quoted = false;
  for (const c of line) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && '&|<>^()%!'.includes(c)) found.push(c);
  }
  return found;
}

test('hook 命令（win32）：可执行文件加 .exe、整体双引号、cmd 下按原参数解析', () => {
  const exe = 'C:\\Program Files (x86)\\Matriarch & Co\\matriarch';
  const line = hookCommandLine([exe, 'hook', 'claude', 'PreToolUse'], 'win32');
  expect(line.startsWith('"')).toBe(true);
  expect(unquotedCmdMeta(line)).toEqual([]);
  const argv = parseWindowsArgv(line);
  expect(argv).toEqual(['C:/Program Files (x86)/Matriarch & Co/matriarch.exe', 'hook', 'claude', 'PreToolUse']);
  // 已带 .exe 的不重复追加；bun 跑源码时两段路径都加引号
  expect(parseWindowsArgv(hookCommandLine(['C:\\bun\\bun.exe', 'D:\\src\\cli.ts', 'hook', 'codex', 'Stop'], 'win32'))).toEqual(['C:/bun/bun.exe', 'D:/src/cli.ts', 'hook', 'codex', 'Stop']);
  // 参数里的双引号被转义
  expect(parseWindowsArgv(hookCommandLine(['C:\\m.exe', 'say "hi"'], 'win32'))).toEqual(['C:/m.exe', 'say "hi"']);
  // 匹配 Claude 安装检测用的结尾格式
  expect(/\shook claude [A-Za-z]+$/.test(line)).toBe(true);
});

test('hook 命令（posix）：保持单引号转义', () => {
  expect(hookCommandLine(['/opt/my app/matriarch', 'hook', 'claude', 'Stop'], 'darwin')).toBe("'/opt/my app/matriarch' hook claude Stop");
  expect(hookCommandLine(['/usr/local/bin/matriarch', 'hook', 'codex', 'Stop'], 'linux')).toBe('/usr/local/bin/matriarch hook codex Stop');
});

test('默认数据目录：win32 为 %APPDATA%\\Matriarch；MATRIARCH_HOME 优先', () => {
  expect(matriarchHome({ APPDATA: 'C:\\Users\\ann\\AppData\\Roaming' }, 'win32')).toBe('C:\\Users\\ann\\AppData\\Roaming\\Matriarch');
  expect(matriarchHome({ USERPROFILE: 'C:\\Users\\ann' }, 'win32')).toBe('C:\\Users\\ann\\AppData\\Roaming\\Matriarch');
  expect(matriarchHome({ APPDATA: 'C:\\x', MATRIARCH_HOME: 'D:\\mx' }, 'win32')).toBe('D:\\mx');
  expect(matriarchHome({ HOME: '/home/ann' }, 'linux').endsWith('.matriarch')).toBe(true);
});

test('git 可执行文件：win32 用 git.exe', () => {
  expect(gitBinary('win32')).toBe('git.exe');
  expect(gitBinary('darwin')).toBe('git');
});

const base = resolve('temp/test-repos/windows');
const repo = join(base, 'repo');
function git(...args: string[]): void {
  const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', ...args], { cwd: repo });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
}
beforeAll(() => {
  rmSync(base, { recursive: true, force: true });
  mkdirSync(join(repo, 'src'), { recursive: true });
  git('init', '-q');
  writeFileSync(join(repo, 'src/a.ts'), 'const a = 1;\r\nfetch(url);\r\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  writeFileSync(join(repo, 'src/a.ts'), 'const a = 1;\r\nfetch(url);\r\nretry(3);\r\n');
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

test('CRLF 文件：git 输出规范为 LF，规则按行匹配的行号正确', () => {
  const diff = gitOut(repo, ['diff', '--no-color', 'HEAD'], 3000, false)!;
  expect(diff).toContain('+retry(3);\n');
  expect(diff.includes('\r')).toBe(false);
  const text = Bun.file(join(repo, 'src/a.ts'));
  return text.text().then((t) => {
    expect(t.includes('\r\n')).toBe(true);
    expect(lineNumberAt(t, t.indexOf('retry'))).toBe(3);
    expect(splitLines(t)[2]).toBe('retry(3);');
  });
});

test('证据路径用反斜杠写的（src\\a.ts）也能核对到文件', () => {
  const m = { evidence: [{ path: 'src\\a.ts' }], source: { kind: 'agent', ref: '' }, createdAt: new Date().toISOString() } as unknown as Memory;
  expect(checkEvidence(repo, m, 'main')).toEqual({ status: 'ok', missing: [] });
});
