import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { collectDiff, commitsIn } from '../capture/git';

export interface ImportCandidate {
  kind: 'doc' | 'fix-commit' | 'agent-memory';
  /** 文档：仓库相对路径；修复提交：完整 sha；Agent 记忆：文件名。 */
  ref: string;
  diff: string;
  text: string;
  commitMessages?: string[];
}

export interface ImportOptions {
  docs?: boolean;
  /** 取最近多少个修复类提交；不给则不读 git 历史。 */
  git?: number;
  /** 成员本地 Agent 记忆目录（只读，只在显式传入时读取）。 */
  agentMemory?: string;
}

/** 修复类提交的说明关键词（git --grep 用字符串；Bun 的 RegExp.source 会把中文转成 \u 转义，git 不认）。 */
const FIX_PATTERN = 'fix|bug|修复|问题|错误|hotfix';
export const FIX_COMMIT = new RegExp(FIX_PATTERN, 'i');
export const DOC_MAX_CHARS = 40_000;
const DOCS_MAX_FILES = 500;
const DOCS_MAX_DEPTH = 8;

function readText(file: string): string | null {
  try {
    const text = readFileSync(file, 'utf8');
    if (text.includes('\0')) return null;
    return text.length > DOC_MAX_CHARS ? `${text.slice(0, DOC_MAX_CHARS)}\n…（已截断：超过 ${DOC_MAX_CHARS} 字符）` : text;
  } catch {
    return null;
  }
}

const isFile = (p: string) => {
  try {
    return lstatSync(p).isFile();
  } catch {
    return false;
  }
};

/** docs/ 下递归找 *.md（不跟随符号链接，跳过隐藏目录与 node_modules）。 */
function markdownUnder(dir: string, depth = 0, acc: string[] = []): string[] {
  if (depth > DOCS_MAX_DEPTH || acc.length >= DOCS_MAX_FILES) return acc;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) markdownUnder(p, depth + 1, acc);
    else if (e.isFile() && e.name.toLowerCase().endsWith('.md') && acc.length < DOCS_MAX_FILES) acc.push(p);
  }
  return acc;
}

function docCandidates(repoRoot: string): ImportCandidate[] {
  const files = [...['AGENTS.md', 'CLAUDE.md'].map((f) => join(repoRoot, f)).filter(isFile), ...markdownUnder(join(repoRoot, 'docs'))];
  const out: ImportCandidate[] = [];
  for (const file of files) {
    const text = readText(file);
    if (text?.trim()) out.push({ kind: 'doc', ref: relative(repoRoot, file).split('\\').join('/'), diff: '', text });
  }
  return out;
}

/** 最近 N 个说明匹配修复关键词的提交（不含合并提交），diff 取该提交的 git show。 */
function fixCommitCandidates(repoRoot: string, n: number): ImportCandidate[] {
  const commits = commitsIn(repoRoot, ['-i', '-E', `--grep=${FIX_PATTERN}`, '--no-merges', `--max-count=${n}`]).filter((c) => FIX_COMMIT.test(c.message));
  const out: ImportCandidate[] = [];
  for (const c of commits.slice(0, n)) {
    const { diff } = collectDiff(repoRoot, { kind: 'commit', sha: c.sha });
    if (!diff.trim()) continue;
    out.push({ kind: 'fix-commit', ref: c.sha, diff, text: c.message, commitMessages: [c.message] });
  }
  return out;
}

/** 指定目录下的 *.md（不递归）；也可直接给一个 .md 文件。只读。 */
function agentMemoryCandidates(path: string): ImportCandidate[] {
  if (!existsSync(path)) return [];
  const files = isFile(path)
    ? [path]
    : (() => {
        try {
          return readdirSync(path, { withFileTypes: true }).filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md')).map((e) => join(path, e.name)).sort();
        } catch {
          return [];
        }
      })();
  const out: ImportCandidate[] = [];
  for (const file of files) {
    if (!file.toLowerCase().endsWith('.md')) continue;
    const text = readText(file);
    if (text?.trim()) out.push({ kind: 'agent-memory', ref: basename(file), diff: '', text });
  }
  return out;
}

/** 冷启动导入的候选：仓库文档 → 修复类提交 → Agent 记忆。 */
export function collectImportCandidates(repoRoot: string, opts: ImportOptions): ImportCandidate[] {
  return [
    ...(opts.docs ? docCandidates(repoRoot) : []),
    ...(opts.git && opts.git > 0 ? fixCommitCandidates(repoRoot, opts.git) : []),
    ...(opts.agentMemory ? agentMemoryCandidates(opts.agentMemory) : []),
  ];
}
