import path from 'node:path';

/**
 * 跨平台（Windows / macOS / Linux）的路径与文本行工具。
 * 约定：仓库内路径（证据、触发文件、规则命中）一律用 `/` 分隔、相对仓库根；文本按行处理时 CRLF / CR / LF 等价。
 */

type PathImpl = Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'>;

/** 仓库内路径规范为 POSIX 写法：`\` → `/`，去掉开头的 `./` 与重复分隔符。 */
export function toPosixPath(p: string): string {
  return p
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^(?:\.\/)+/, '');
}

/** 规范证据列表里的路径（其余字段原样保留）。 */
export function normalizeEvidence<T extends { path: string }>(evidence: T[]): T[] {
  return evidence.map((e) => ({ ...e, path: toPosixPath(e.path) }));
}

/**
 * 绝对路径 → 相对仓库根的 POSIX 路径；仓库外或就是仓库根时返回 null。
 * `p` 可注入 `path.win32` 在非 Windows 上模拟（盘符、反斜杠、大小写不敏感都由它处理）。
 */
export function repoRelative(absPath: string, repoRoot: string, p: PathImpl = path): string | null {
  const rel = p.relative(repoRoot, absPath);
  if (rel === '' || rel === '..' || rel.startsWith(`..${p.sep}`) || rel.startsWith('../') || p.isAbsolute(rel)) return null;
  return rel.split(p.sep).join('/');
}

/** 按行切分，CRLF / CR / LF 都算一个换行，行内不留 `\r`。 */
export function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

/** 文本中第 index 个字符所在行号（从 1 起；CRLF 只算一次换行）。 */
export function lineNumberAt(text: string, index: number): number {
  let line = 1;
  const end = Math.min(index, text.length);
  for (let i = 0; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) line++;
    else if (c === 13 && text.charCodeAt(i + 1) !== 10) line++;
  }
  return line;
}
