import { join } from 'node:path';

export interface ServerConfig {
  dataDir: string;
  port: number;
  publicUrl: string;
  /** 混合检索的本地向量模型。 */
  embed: { enabled: boolean; modelDir: string; allowDownload: boolean };
}

export function loadServerConfig(env: Record<string, string | undefined>): ServerConfig {
  const port = env.MATRIARCH_PORT ? Number(env.MATRIARCH_PORT) : 8741;
  const dataDir = env.MATRIARCH_DATA ?? './data';
  return {
    dataDir,
    port,
    publicUrl: env.MATRIARCH_PUBLIC_URL ?? `http://localhost:${port}`,
    embed: {
      enabled: env.MATRIARCH_EMBED !== 'off',
      modelDir: env.MATRIARCH_EMBED_MODEL_DIR ?? join(dataDir, 'models'),
      allowDownload: env.MATRIARCH_EMBED_DOWNLOAD === '1',
    },
  };
}
