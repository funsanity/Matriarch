import { homedir } from 'node:os';
import path, { join } from 'node:path';

/** 员工端数据目录：MATRIARCH_HOME，否则 Windows 为 %APPDATA%\Matriarch、其他系统为 ~/.matriarch。env / platform 可注入（测试模拟 Windows）。 */
export function matriarchHome(env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (env.MATRIARCH_HOME) return p.resolve(env.MATRIARCH_HOME);
  if (platform === 'win32') return p.join(env.APPDATA || p.join(env.USERPROFILE || homedir(), 'AppData', 'Roaming'), 'Matriarch');
  return p.join(homedir(), '.matriarch');
}

export function homePath(...parts: string[]): string {
  return join(matriarchHome(), ...parts);
}
