import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { matchErrors, matchFiles, normalizeError, toRepoPath } from '../src/triggers';
import { entryWith } from './helpers';

const sig = normalizeError("TypeError: Cannot read properties of undefined (reading 'updateArea') at /Users/a/p/TopBar.ts:42:7");

test('同一报错不同路径与行号可匹配', () => {
  const out = "TypeError: Cannot read properties of undefined (reading 'updateArea')\n    at /home/ci/w/TopBar.ts:88:3";
  expect(matchErrors(out, [entryWith({ errorSignatures: [sig] })])).toHaveLength(1);
});

test('无关报错不匹配', () => {
  expect(matchErrors('SyntaxError: Unexpected token }', [entryWith({ errorSignatures: [sig] })])).toHaveLength(0);
});

test('中文报错关键行可匹配', () => {
  const s = normalizeError('资源加载失败：texture/bg 不存在');
  expect(matchErrors('[warn] 开始加载\n资源加载失败：texture/bg2 不存在', [entryWith({ errorSignatures: [s] })])).toHaveLength(1);
});

test('normalizeError 去掉绝对路径、行列号、十六进制、长数字与时间戳', () => {
  const n = normalizeError('2026-11-28T10:00:01.123Z Error: failed at /a/b/c/Foo.ts:12:3 code 0xdeadbeef id 123456');
  expect(n).toContain('foo.ts');
  expect(n).not.toContain('/a/b');
  expect(n).not.toContain(':12');
  expect(n).not.toContain('0xdeadbeef');
  expect(n).not.toContain('123456');
  expect(n).not.toContain('2026');
});

test('normalizeError 无关键行时保留首个非空行', () => {
  expect(normalizeError('\n\n  Segmentation fault  \nmore')).toBe('segmentation fault');
});

test('空签名不匹配任何输出', () => {
  expect(matchErrors('Error: x failed', [entryWith({ errorSignatures: [''] })])).toHaveLength(0);
});

const tmp = mkdtempSync(join(resolve('temp'), 'triggers-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test('toRepoPath: 子目录 cwd 与绝对路径换算', () => {
  expect(toRepoPath('/r/p/assets/ui/TopBar.ts', '/r/p')).toBe('assets/ui/TopBar.ts');
});

test('toRepoPath: 仓库外返回 null', () => {
  expect(toRepoPath('/etc/hosts', '/r/p')).toBeNull();
  expect(toRepoPath('/r/px/a.ts', '/r/p')).toBeNull();
});

test('toRepoPath: 符号链接解析到真实路径后再换算', () => {
  const repo = join(tmp, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'a.ts'), '');
  const link = join(tmp, 'link');
  symlinkSync(repo, link);
  expect(toRepoPath(join(link, 'src', 'a.ts'), repo)).toBe('src/a.ts');
  // 尚不存在的新文件也能换算
  expect(toRepoPath(join(link, 'src', 'new.ts'), repo)).toBe('src/new.ts');
});

test('matchFiles 支持 glob 与精确路径', () => {
  expect(matchFiles('assets/scripts/ui/TopBar.ts', [entryWith({ files: ['assets/scripts/ui/*.ts'] })])).toHaveLength(1);
  expect(matchFiles('assets/scripts/ui/TopBar.ts', [entryWith({ files: ['assets/scripts/ui/TopBar.ts'] })])).toHaveLength(1);
  expect(matchFiles('assets/scripts/ui/Shop.ts', [entryWith({ files: ['assets/scripts/ui/TopBar.ts'] })])).toHaveLength(0);
});
