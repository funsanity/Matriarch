import { existsSync } from 'node:fs';
import { hostname } from 'node:os';

/** 安装 / 体检 / 卸载用到的系统交互；测试注入以重定向 HOME、SHELL、PATH 并拦截外部命令。 */
export interface Sys {
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  /** 正在运行的可执行文件（编译产物 = 客户端本身；bun 跑源码 = bun）。 */
  execPath: string;
  hostname: string;
  /** 在 env.PATH 中查找命令。 */
  which(cmd: string): string | null;
  /** 路径是否存在（检测桌面应用）。 */
  exists(path: string): boolean;
  /** 同步运行外部命令（Windows 写用户 PATH）。 */
  run(argv: string[]): { code: number; stdout: string; stderr: string };
  /** 分离运行、不等待（Windows 删除运行中的 exe）。 */
  spawnDetached(argv: string[]): void;
}

export function resolveSys(over: Partial<Sys> = {}): Sys {
  const env = over.env ?? process.env;
  const platform = over.platform ?? process.platform;
  return {
    env,
    platform,
    execPath: over.execPath ?? process.execPath,
    hostname: over.hostname ?? hostname(),
    which: over.which ?? ((cmd) => Bun.which(cmd, { PATH: env.PATH ?? env.Path ?? '' })),
    exists: over.exists ?? ((p) => existsSync(p)),
    run: over.run ?? ((argv) => {
      try {
        const r = Bun.spawnSync(argv, { stdout: 'pipe', stderr: 'pipe' });
        return { code: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
      } catch (err) {
        return { code: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) };
      }
    }),
    spawnDetached: over.spawnDetached ?? ((argv) => {
      // Windows：cmd /s /c "<整串>" 需要原样传参，避免再被加一层引号
      const p = Bun.spawn(argv, { stdio: ['ignore', 'ignore', 'ignore'], detached: true, windowsHide: true, windowsVerbatimArguments: platform === 'win32' } as any);
      p.unref();
    }),
  };
}

/** 编译出的客户端可执行文件（而不是 bun 跑源码）；判定规则与 matriarchCommand 一致。 */
export function isCompiledBinary(execPath: string): boolean {
  return !(execPath.split(/[\\/]/).pop() ?? '').startsWith('bun');
}
