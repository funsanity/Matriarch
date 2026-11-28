import { expect, test } from 'bun:test';
import path from 'node:path';
import { lineNumberAt, repoRelative, splitLines, toPosixPath } from '../src/portable';

test('证据路径统一为 /：src\\a.ts → src/a.ts，去掉 ./ 与重复分隔符', () => {
  expect(toPosixPath('src\\a.ts')).toBe('src/a.ts');
  expect(toPosixPath('.\\src\\\\lib\\a.ts')).toBe('src/lib/a.ts');
  expect(toPosixPath('  ./src//a.ts ')).toBe('src/a.ts');
  expect(toPosixPath('src/a.ts')).toBe('src/a.ts');
});

test('repoRelative（path.win32 模拟）：盘符、反斜杠、大小写不敏感，仓库外为 null', () => {
  const w = path.win32;
  expect(repoRelative('C:\\work\\repo\\src\\a.ts', 'C:\\work\\repo', w)).toBe('src/a.ts');
  expect(repoRelative('c:\\Work\\Repo\\src\\Sub\\b.ts', 'C:\\work\\repo', w)).toBe('src/Sub/b.ts');
  expect(repoRelative('C:/work/repo/src/a.ts', 'C:\\work\\repo', w)).toBe('src/a.ts');
  expect(repoRelative('D:\\other\\a.ts', 'C:\\work\\repo', w)).toBeNull();
  expect(repoRelative('C:\\work\\a.ts', 'C:\\work\\repo', w)).toBeNull();
  expect(repoRelative('C:\\work\\repo', 'C:\\work\\repo', w)).toBeNull();
  expect(repoRelative('/r/p/src/a.ts', '/r/p', path.posix)).toBe('src/a.ts');
});

test('CRLF / CR / LF 混合文本按行切分，行号与 LF 文本一致', () => {
  const lf = 'const a = 1;\nfetch(url);\n\nretry(3);\n';
  const crlf = lf.replace(/\n/g, '\r\n');
  expect(splitLines(crlf)).toEqual(splitLines(lf));
  expect(splitLines(crlf)).toEqual(['const a = 1;', 'fetch(url);', '', 'retry(3);', '']);
  expect(splitLines('a\rb\r\nc')).toEqual(['a', 'b', 'c']);
  for (const text of [lf, crlf]) {
    expect(lineNumberAt(text, text.indexOf('fetch'))).toBe(2);
    expect(lineNumberAt(text, text.indexOf('retry'))).toBe(4);
    expect(lineNumberAt(text, 0)).toBe(1);
  }
  // 正则在 CRLF 文本上按 m 标志匹配行尾：先切行再逐行匹配，行号正确且行尾不带 \r
  const hits = splitLines(crlf).flatMap((l, i) => (/\(\d+\);$/.test(l) ? [i + 1] : []));
  expect(hits).toEqual([4]);
});
