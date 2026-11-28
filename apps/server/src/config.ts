import { join } from 'node:path';

export interface ServerConfig {
  dataDir: string;
  port: number;
  publicUrl: string;
  /** 维护任务（过期、健康分、定时复审、触发复审、每周简报、向量补建等）的执行间隔；到点判断仍按设置里的时间。 */
  maintenanceIntervalMs: number;
  /** 混合检索的本地向量模型。fake：测试用内置同义词假向量器（只在 MATRIARCH_FAKE_MODELS 设置时允许）。 */
  embed: { enabled: boolean; fake: boolean; modelDir: string; allowDownload: boolean };
}

export const DEFAULT_MAINTENANCE_INTERVAL_MS = 3_600_000;
export const MIN_MAINTENANCE_INTERVAL_MS = 1000;

function maintenanceInterval(raw: string | undefined): number {
  const n = raw?.trim() ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAINTENANCE_INTERVAL_MS;
  return Math.max(MIN_MAINTENANCE_INTERVAL_MS, Math.round(n));
}

export function loadServerConfig(env: Record<string, string | undefined>): ServerConfig {
  const port = env.MATRIARCH_PORT ? Number(env.MATRIARCH_PORT) : 8741;
  const dataDir = env.MATRIARCH_DATA ?? './data';
  const wantsFake = env.MATRIARCH_EMBED === 'fake';
  const fake = wantsFake && !!env.MATRIARCH_FAKE_MODELS;
  return {
    dataDir,
    port,
    publicUrl: env.MATRIARCH_PUBLIC_URL ?? `http://localhost:${port}`,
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
