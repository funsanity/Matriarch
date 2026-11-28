import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gitOut } from '../check/git';
import { managedPaths } from '../install/rules';

export type DiffScope = { kind: 'uncommitted' } | { kind: 'commit'; sha?: string } | { kind: 'range'; from: string; to: string };

export interface CommitInfo {
  sha: string;
  authorEmail: string;
  message: string;
  changedLines: number;
}

/** 客户端上传前的 diff 上限（服务端还会再按文件截断）。 */
export const DIFF_MAX_BYTES = 2 * 1024 * 1024;
const UNTRACKED_MAX_FILES = 200;
const UNTRACKED_MAX_BYTES = 200 * 1024;
const GIT_TIMEOUT = 15_000;
const REF = /^[\w./~^@{}-]{1,200}$/;

/** 可安全交给 git 的 ref：限定字符，且不能以 - 开头（否则会被 git 当成选项，如 --output=…）。 */
export function isSafeRef(ref: string): boolean {
  return REF.test(ref) && !ref.startsWith('-');
}

/** 范围里有不安全的 ref 时返回说明，否则 null。 */
export function scopeError(scope: DiffScope): string | null {
  const refs = scope.kind === 'commit' ? (scope.sha ? [scope.sha] : []) : scope.kind === 'range' ? [scope.from, scope.to] : [];
  const bad = refs.find((r) => !isSafeRef(r));
  return bad === undefined ? null : `无效的 git ref：${bad}（不能以 - 开头，只能含字母、数字与 ./~^@{}-）`;
}

/** 按 diff --git 边界截到上限，避免切断半个文件。 */
export function capDiff(diff: string, max = DIFF_MAX_BYTES): string {
  if (Buffer.byteLength(diff) <= max) return diff;
  const cut = Buffer.from(diff).subarray(0, max).toString('utf8');
  const lastFile = cut.lastIndexOf('\ndiff --git ');
  return `${lastFile > 0 ? cut.slice(0, lastFile + 1) : cut}\n# [客户端已截断：diff 超过 ${Math.round(max / 1024 / 1024)} MB]\n`;
}

/** 去掉 matriarch 安装写入的工具配置（.mcp.json、CLAUDE.md 规则块等）与 .matriarch/ 下文件的 diff 段：它们不是这次经验的一部分。 */
export function withoutManaged(diff: string, repoRoot: string): string {
  const { files, dirPrefix } = managedPaths(repoRoot);
  const skip = (path: string) => files.has(path) || path.startsWith(dirPrefix);
  return diff
    .split(/(?=^diff --git )/m)
    .filter((part) => {
      const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(part);
      return !m || !(skip(m[1]!) && skip(m[2]!));
    })
    .join('');
}

function untrackedDiff(repoRoot: string): string {
  const list = gitOut(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'], GIT_TIMEOUT, false);
  if (!list) return '';
  const parts: string[] = [];
  for (const file of list.split('\0').filter(Boolean).slice(0, UNTRACKED_MAX_FILES)) {
    try {
      const abs = join(repoRoot, file);
      if (statSync(abs).size > UNTRACKED_MAX_BYTES) continue;
      const text = readFileSync(abs, 'utf8');
      if (text.includes('\0')) continue; // 二进制
      const lines = text.split('\n');
      if (lines.at(-1) === '') lines.pop();
      parts.push(`diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`);
    } catch {
      // 读不了的文件跳过
    }
  }
  return parts.join('');
}

/** 每条提交：\x1e 开头，sha\0邮箱\0完整说明（标题 + 正文，排查过程与验证常写在正文里）\x1f，随后是 numstat 行。 */
export function commitsIn(repoRoot: string, revArgs: string[]): CommitInfo[] {
  const out = gitOut(repoRoot, ['log', '--no-color', '--numstat', '--format=%x1e%H%x00%ae%x00%B%x1f', ...revArgs], GIT_TIMEOUT);
  if (!out) return [];
  const commits: CommitInfo[] = [];
  for (const block of out.split('\x1e').filter((b) => b.trim())) {
    const end = block.indexOf('\x1f');
    const [sha, authorEmail, ...rest] = (end === -1 ? block : block.slice(0, end)).split('\0');
    let changedLines = 0;
    for (const line of (end === -1 ? '' : block.slice(end + 1)).split('\n')) {
      const [add, del] = line.split('\t');
      changedLines += (Number(add) || 0) + (Number(del) || 0);
    }
    commits.push({ sha: sha!.trim(), authorEmail: authorEmail ?? '', message: rest.join('\0').trim(), changedLines });
  }
  return commits;
}

/** 收集 diff：未提交（含未跟踪文本文件）/ 某次提交 / 提交范围。非 git 目录或命令失败 → 空 diff。 */
export function collectDiff(repoRoot: string, scope: DiffScope): { diff: string; commits: CommitInfo[] } {
  if (scope.kind === 'uncommitted') {
    const tracked = gitOut(repoRoot, ['diff', '--no-color', 'HEAD'], GIT_TIMEOUT, false) ?? gitOut(repoRoot, ['diff', '--no-color', '--cached'], GIT_TIMEOUT, false) ?? '';
    return { diff: capDiff(withoutManaged(tracked + untrackedDiff(repoRoot), repoRoot)), commits: [] };
  }
  if (scopeError(scope)) return { diff: '', commits: [] };
  if (scope.kind === 'commit') {
    const sha = scope.sha ?? 'HEAD';
    return { diff: capDiff(gitOut(repoRoot, ['show', '--no-color', '--format=', sha], GIT_TIMEOUT, false) ?? ''), commits: commitsIn(repoRoot, ['-1', sha]) };
  }
  const range = `${scope.from}..${scope.to}`;
  return { diff: capDiff(gitOut(repoRoot, ['diff', '--no-color', range], GIT_TIMEOUT, false) ?? ''), commits: commitsIn(repoRoot, [range]) };
}
