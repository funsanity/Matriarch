import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { RecallEntry } from './types';

const KEY_LINE = /error|exception|failed|cannot|undefined|not found|错误|失败|异常/i;

/** 规范化报错文本，使不同机器、路径、行号下的同一错误可比较。 */
export function normalizeError(text: string): string {
  const lines = text
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t ][\d:.]+z?/g, ' ')
    .replace(/(?:[a-z]:)?(?:[\\/][^\s:'"()\\/]+){2,}/g, (p) => p.split(/[\\/]/).pop() ?? p)
    .replace(/:\d+(?::\d+)?/g, '')
    .replace(/0x[0-9a-f]+/g, ' ')
    .replace(/\b\d{3,}\b/g, ' ')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0);
  const keyLines = lines.filter((l) => KEY_LINE.test(l));
  if (keyLines.length > 0) return keyLines.join('\n');
  return lines[0] ?? '';
}

function tokens(line: string): Set<string> {
  return new Set(line.split(/[^\p{L}\p{N}_]+/u).filter((t) => t.length > 0));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/** 用命令输出匹配记忆的错误特征。 */
export function matchErrors(output: string, entries: RecallEntry[]): { entry: RecallEntry; signature: string }[] {
  const norm = normalizeError(output);
  if (!norm) return [];
  const outLines = norm.split('\n').map(tokens);
  const hits: { entry: RecallEntry; signature: string }[] = [];
  for (const entry of entries) {
    for (const raw of entry.triggers.errorSignatures) {
      const signature = normalizeError(raw);
      if (!signature) continue;
      const matched =
        norm.includes(signature) ||
        signature.split('\n').some((sl) => {
          const st = tokens(sl);
          return outLines.some((ol) => jaccard(st, ol) >= 0.6);
        });
      if (matched) {
        hits.push({ entry, signature: raw });
        break;
      }
    }
  }
  return hits;
}

function realpathLoose(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = dirname(p);
    if (parent === p) return p;
    return join(realpathLoose(parent), basename(p));
  }
}

/** 绝对路径 → 相对仓库根的 POSIX 路径；仓库外返回 null。 */
export function toRepoPath(absPath: string, repoRoot: string): string | null {
  const root = realpathLoose(repoRoot);
  const file = realpathLoose(absPath);
  const rel = relative(root, file);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

export function matchFiles(repoPath: string, entries: RecallEntry[]): { entry: RecallEntry; pattern: string }[] {
  const hits: { entry: RecallEntry; pattern: string }[] = [];
  for (const entry of entries) {
    const pattern = entry.triggers.files.find((p) => p === repoPath || new Bun.Glob(p).match(repoPath));
    if (pattern) hits.push({ entry, pattern });
  }
  return hits;
}
