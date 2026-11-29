import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export interface ServerConfig {
  dataDir: string;
  port: number;
  publicUrl: string;
  /** 维护任务（过期、健康分、定时复审、触发复审、每周简报、向量补建等）的执行间隔；到点判断仍按设置里的时间。 */
  maintenanceIntervalMs: number;
  /** 混合检索的本地向量模型。fake：测试用内置同义词假向量器（只在 MATRIARCH_FAKE_MODELS 设置时允许）。 */
  embed: { enabled: boolean; fake: boolean; modelDir: string; allowDownload: boolean };
}

/**
 * 安装目录里的 server.json（`matriarch-server install` 写入，`serve --config` 读取作为默认值）。
 * env：服务进程的环境变量默认值（安装时的 PATH 等；系统服务默认只有很短的 PATH，而服务端要调用 claude / codex / git）。
 */
export interface ServerJson {
  port?: number;
  publicUrl?: string;
  dataDir?: string;
  autostart?: boolean;
  label?: string;
  scope?: 'user' | 'system';
  /** 系统级服务的运行用户（sudo 安装时的 SUDO_USER）；用户级不写。 */
  user?: string;
  env?: Record<string, string>;
}

export const DEFAULT_PORT = 8741;
export const DEFAULT_MAINTENANCE_INTERVAL_MS = 3_600_000;
export const MIN_MAINTENANCE_INTERVAL_MS = 1000;

function maintenanceInterval(raw: string | undefined): number {
  const n = raw?.trim() ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAINTENANCE_INTERVAL_MS;
  return Math.max(MIN_MAINTENANCE_INTERVAL_MS, Math.round(n));
}

export function isValidPort(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 65535;
}

/** 进程环境变量优先；server.json（及其 env 字段）只作默认值。 */
export function loadServerConfig(processEnv: Record<string, string | undefined>, file: ServerJson = {}): ServerConfig {
  const env: Record<string, string | undefined> = { ...file.env, ...processEnv };
  const port = env.MATRIARCH_PORT ? Number(env.MATRIARCH_PORT) : (file.port ?? DEFAULT_PORT);
  const dataDir = env.MATRIARCH_DATA ?? file.dataDir ?? './data';
  const wantsFake = env.MATRIARCH_EMBED === 'fake';
  const fake = wantsFake && !!env.MATRIARCH_FAKE_MODELS;
  return {
    dataDir,
    port,
    publicUrl: env.MATRIARCH_PUBLIC_URL ?? file.publicUrl ?? `http://localhost:${port}`,
    maintenanceIntervalMs: maintenanceInterval(env.MATRIARCH_MAINTENANCE_INTERVAL_MS),
    embed: {
      // fake 未获允许时关闭向量（纯关键词），不去加载真实模型
      enabled: env.MATRIARCH_EMBED !== 'off' && (!wantsFake || fake),
      fake,
      modelDir: env.MATRIARCH_EMBED_MODEL_DIR ?? join(dataDir, 'models'),
      allowDownload: env.MATRIARCH_EMBED_DOWNLOAD === '1',
    },
  };
}

/** 读取并校验 server.json；相对 dataDir 按配置文件所在目录解析。 */
export function readServerJson(file: string): ServerJson {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`无法读取配置文件 server.json（${file}）：${(err as Error).message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`配置文件 server.json（${file}）格式错误：应为 JSON 对象`);
  const o = raw as Record<string, unknown>;
  const out: ServerJson = {};
  if (o.port !== undefined) {
    if (!isValidPort(o.port)) throw new Error(`配置文件 server.json（${file}）中的端口无效：${JSON.stringify(o.port)}`);
    out.port = o.port;
  }
  if (typeof o.publicUrl === 'string') out.publicUrl = o.publicUrl;
  if (typeof o.dataDir === 'string') out.dataDir = isAbsolute(o.dataDir) ? o.dataDir : resolve(dirname(file), o.dataDir);
  if (typeof o.autostart === 'boolean') out.autostart = o.autostart;
  if (typeof o.label === 'string' && o.label) out.label = o.label;
  if (o.scope === 'user' || o.scope === 'system') out.scope = o.scope;
  if (typeof o.user === 'string' && o.user) out.user = o.user;
  if (o.env && typeof o.env === 'object' && !Array.isArray(o.env)) {
    out.env = Object.fromEntries(Object.entries(o.env as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'));
  }
  return out;
}

/** 原子写入（先写临时文件再改名）。 */
export function writeServerJson(file: string, cfg: ServerJson): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`);
  renameSync(tmp, file);
}
