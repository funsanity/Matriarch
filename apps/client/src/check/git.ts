/** git 可执行文件名：Windows 上显式用 git.exe。 */
export function gitBinary(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'git.exe' : 'git';
}

/** 只读 git 调用；失败返回 null（仓库损坏、非 git 目录都不抛错）。输出的 CRLF 统一为 LF（Windows 换行的文件 / 提交信息）。 */
export function gitOut(repoRoot: string, args: string[], timeoutMs = 3000, trim = true): string | null {
  try {
    const r = Bun.spawnSync([gitBinary(), '-c', 'core.quotepath=false', ...args], { cwd: repoRoot, stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    if (r.exitCode !== 0) return null;
    const out = r.stdout.toString().replace(/\r\n/g, '\n');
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
