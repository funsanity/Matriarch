import nativePath, { posix, win32 } from 'node:path';
import type { Os, Scope } from './types';

export function pathFor(os: Os) {
  return os === 'win32' ? win32 : posix;
}

/** 默认安装目录。 */
export function defaultPrefix(os: Os, scope: Scope, env: Record<string, string | undefined>, home: string): string {
  const p = pathFor(os);
  if (os === 'win32') {
    if (scope === 'system') return p.join(env.ProgramData ?? env.PROGRAMDATA ?? 'C:\\ProgramData', 'Matriarch');
    return p.join(env.LOCALAPPDATA ?? p.join(home, 'AppData', 'Local'), 'Matriarch', 'server');
  }
  if (scope === 'system') return '/opt/matriarch';
  if (os === 'darwin') return p.join(home, 'Library', 'Application Support', 'Matriarch', 'server');
  return p.join(env.XDG_DATA_HOME || p.join(home, '.local', 'share'), 'matriarch');
}

/** 默认服务名：launchd 用反向域名标签，systemd 与计划任务用 matriarch。 */
export function defaultLabel(os: Os): string {
  return os === 'darwin' ? 'io.matriarch.server' : 'matriarch';
}

export function exeName(os: Os): string {
  return os === 'win32' ? 'matriarch-server.exe' : 'matriarch-server';
}

/** 安装目录内的固定布局（契约）。要在本机文件系统上操作，用本机的 path 实现。 */
export function layout(os: Os, prefix: string) {
  const p = nativePath;
  const logs = p.join(prefix, 'logs');
  return {
    exe: p.join(prefix, exeName(os)),
    config: p.join(prefix, 'server.json'),
    data: p.join(prefix, 'data'),
    logs,
    log: p.join(logs, 'server.log'),
    pid: p.join(logs, 'server.pid'),
    onnxruntime: p.join(prefix, 'onnxruntime'),
    clients: p.join(prefix, 'clients'),
  };
}
