export interface ServerConfig {
  dataDir: string;
  port: number;
  publicUrl: string;
}

export function loadServerConfig(env: Record<string, string | undefined>): ServerConfig {
  const port = env.MATRIARCH_PORT ? Number(env.MATRIARCH_PORT) : 8741;
  return {
    dataDir: env.MATRIARCH_DATA ?? './data',
    port,
    publicUrl: env.MATRIARCH_PUBLIC_URL ?? `http://localhost:${port}`,
  };
}
