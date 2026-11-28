export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * 镜像用的 git 环境：不读系统配置、从不交互；默认再把 HOME 指到镜像目录内的空目录、
 * 全局配置指到空设备，既不读也不写主机用户的 git 配置。
 * useHostConfig=true 时保留主机 HOME 与全局配置（远程推送要用主机自己的凭据助手时由运维显式开启）。
 * 继承的 GIT_* 变量（如 GIT_DIR、GIT_INDEX_FILE）一律清掉，避免指到别的仓库。
 */
export function gitEnv(home: string, opts: { useHostConfig?: boolean } = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, val] of Object.entries(process.env)) {
    if (val !== undefined && !k.startsWith('GIT_')) env[k] = val;
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  // 错误信息固定为英文，便于识别"非快进"等情况（提交内容仍按 UTF-8 保存）
  env.LC_ALL = 'C';
  env.LANGUAGE = 'C';
  if (!opts.useHostConfig) {
    env.HOME = home;
    env.XDG_CONFIG_HOME = home;
    env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  }
  return env;
}

/** 运行一次系统 git（异步，不阻塞服务端）；超时即杀进程。 */
export async function runGit(cwd: string, args: string[], env: Record<string, string>, timeoutMs = 60_000): Promise<GitResult> {
  const proc = Bun.spawn(['git', '-c', 'core.quotepath=false', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}
