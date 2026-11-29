import { existsSync, readdirSync } from 'node:fs';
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

/** serve 在数据目录里创建的条目（数据库及其 WAL 文件、向量模型、Git 镜像、模型调用的临时目录）与环境检查的探针文件。 */
const DATA_ENTRY = /^(matriarch\.sqlite(-wal|-shm|-journal)?|models|mirrors|tmp|\.write-test-\d+|\.DS_Store)$/;
/** 安装目录里属于 Matriarch 的条目（安装包文件、配置及其临时文件、数据与日志目录、Windows 计划任务脚本）。 */
const PREFIX_ENTRY = /^(matriarch-server(\.exe)?|server\.json(\.tmp-\d+)?|data|logs|onnxruntime|clients|install\.(sh|ps1|cmd)|README\.txt|.+\.task\.ps1|\.DS_Store)$/;
/** 卸载时各目录里可以删除的文件。 */
export const OWNED_FILES = {
  data: DATA_ENTRY,
  logs: /^server\.(log|pid)$/,
  clients: /^matriarch-(darwin|linux|windows)-[a-z0-9]+(\.exe)?$/,
  onnxruntime: /onnxruntime|^DirectML\.dll$/i,
} as const;

function entries(dir: string): string[] | null {
  try {
    return readdirSync(dir);
  } catch {
    return null;
  }
}

/** 数据目录可以交给 Matriarch（chown -R、--purge）：不存在、为空、只有 Matriarch 的条目，或已有 matriarch.sqlite。 */
export function isMatriarchDataDir(dir: string): boolean {
  if (!existsSync(dir)) return true;
  const list = entries(dir);
  if (list === null) return false;
  return list.includes('matriarch.sqlite') || list.every((n) => DATA_ENTRY.test(n));
}

/** 安装目录可以使用：不存在、为空、已有 server.json（重新安装），或只有 Matriarch 的条目。 */
export function isMatriarchPrefix(dir: string): boolean {
  if (!existsSync(dir)) return true;
  const list = entries(dir);
  if (list === null) return false;
  return list.includes('server.json') || list.every((n) => PREFIX_ENTRY.test(n));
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
