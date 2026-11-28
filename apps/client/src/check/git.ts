/** 只读 git 调用；失败返回 null（仓库损坏、非 git 目录都不抛错）。 */
export function gitOut(repoRoot: string, args: string[], timeoutMs = 3000, trim = true): string | null {
  try {
    const r = Bun.spawnSync(['git', '-c', 'core.quotepath=false', ...args], { cwd: repoRoot, stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    if (r.exitCode !== 0) return null;
    const out = r.stdout.toString();
    return trim ? out.trim() : out;
  } catch {
    return null;
  }
}

/** 主分支：origin/HEAD 指向的分支，否则 main，再否则 master。 */
export function mainBranchOf(repoRoot: string): string | null {
  const head = gitOut(repoRoot, ['rev-parse', '--abbrev-ref', 'origin/HEAD']);
  if (head && head !== 'origin/HEAD') return head;
  for (const b of ['main', 'master']) if (gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]) !== null) return b;
  return null;
}
