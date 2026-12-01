export interface ModelRequest {
  system: string;
  user: string;
  /** 期望输出的 JSON Schema（供支持结构化输出的模型使用）。 */
  schema: Record<string, unknown>;
  timeoutMs?: number;
}

export interface ModelAdapter {
  /** 展示给管理员的名称，例如 "Claude Code 命令行（opus）"。 */
  readonly label: string;
  /** 返回模型的原始文本输出（应为 JSON，但调用方必须容错）。 */
  complete(req: ModelRequest): Promise<string>;
}

export type ModelRole = 'generator' | 'reviewer' | 'curator';
export const MODEL_ROLES: ModelRole[] = ['generator', 'reviewer', 'curator'];

export type ModelConfig =
  | { kind: 'anthropic-api'; apiKey: string; baseUrl?: string; model?: string; fallbacks?: boolean }
  | { kind: 'openai-api'; apiKey: string; baseUrl?: string; model: string }
  | { kind: 'claude-cli'; model?: string; binary?: string }
  | { kind: 'codex-cli'; model?: string; binary?: string }
  | { kind: 'fake'; script: string };

export interface ModelRegistry {
  /** 未配置时返回的适配器在调用时抛 ModelNotConfiguredError（调用方据此排队/降级）。 */
  get(role: ModelRole): ModelAdapter;
  has(role: ModelRole): boolean;
}

/** 该角色尚未配置模型。callJson 不重试此错误。 */
export class ModelNotConfiguredError extends Error {
  constructor(readonly role: ModelRole) {
    super(`未配置${role}模型`);
    this.name = 'ModelNotConfiguredError';
  }
}

/** 模型输出无法解析或不满足结构时抛出。 */
export class ModelOutputError extends Error {
  constructor(message: string, readonly raw?: string) {
    super(message);
    this.name = 'ModelOutputError';
  }
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  stdin?: string;
  timeoutMs?: number;
}

export type Runner = (cmd: string[], opts: RunOptions) => Promise<RunResult>;

export const DEFAULT_TIMEOUT_MS = 180_000;
/** 单次模型调用的默认硬时限（API 与命令行都适用）；调用方可用 ModelRequest.timeoutMs 覆盖。 */
export const MODEL_CALL_TIMEOUT_MS = 300_000;
/** 命令行进程被杀后，最多再等多久收集输出（孙进程可能一直占着管道）。 */
const KILL_GRACE_MS = 3_000;

/** 默认执行器：Bun.spawn，超时即杀进程。 */
export const spawnRunner: Runner = async (cmd, opts) => {
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: opts.env,
    stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let grace: ReturnType<typeof setTimeout> | undefined;
  const abandoned = new Promise<never>((_, reject) => {
    grace = setTimeout(() => {
      proc.kill();
      grace = setTimeout(() => reject(new Error('命令行模型超时，已终止')), KILL_GRACE_MS);
    }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  });
  try {
    const done = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const [stdout, stderr, code] = await Promise.race([done, abandoned]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(grace);
  }
};

/** 子进程环境：继承 PATH/HOME 等登录所需变量，去掉可能把项目配置带进来的变量。 */
export function cleanEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith('MATRIARCH_') || k === 'CLAUDE_PROJECT_DIR' || k === 'CLAUDECODE') delete env[k];
  }
  return { ...env, ...extra };
}
