import type { Profile } from '../config/profiles';

export const DEFAULT_TIMEOUT_MS = 5000;

/** 网络不可达、超时或服务端 5xx 之外的连接问题。 */
export class ApiUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApiUnavailable';
  }
}

/** 服务端返回的业务错误。 */
export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

type Query = Record<string, string | number | boolean | undefined | null>;

/** 需要服务端调用模型（生成 + 审查，可能重试）的请求：等待上限 10 分钟。 */
export const MODEL_CALL_TIMEOUT_MS = 600_000;

export class Api {
  private readonly base: string;
  private readonly timeoutMs: number;

  constructor(readonly profile: Pick<Profile, 'server' | 'token'>, opts: { timeoutMs?: number } = {}) {
    this.base = `${profile.server.replace(/\/+$/, '')}/api/v1`;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  get<T = any>(path: string, query?: Query): Promise<T> {
    return this.request<T>('GET', path, undefined, query);
  }

  post<T = any>(path: string, body?: unknown, opts: { timeoutMs?: number } = {}): Promise<T> {
    return this.request<T>('POST', path, body ?? {}, undefined, opts.timeoutMs);
  }

  put<T = any>(path: string, body?: unknown): Promise<T> {
    return this.request<T>('PUT', path, body ?? {});
  }

  del<T = any>(path: string): Promise<T> {
    return this.request<T>('DELETE', path);
  }

  async request<T>(method: string, path: string, body?: unknown, query?: Query, timeoutMs = this.timeoutMs): Promise<T> {
    const url = new URL(`${this.base}${path.startsWith('/') ? path : `/${path}`}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: { authorization: `Bearer ${this.profile.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new ApiUnavailable(`服务端不可达：${err instanceof Error ? err.message : String(err)}`);
    }
    const text = await res.text().catch(() => '');
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      if (res.status >= 502 && res.status <= 504 && !data?.code) throw new ApiUnavailable(`服务端暂时不可用（${res.status}）`);
      throw new ApiError(res.status, data?.code ?? 'HTTP_ERROR', data?.message ?? `HTTP ${res.status}`);
    }
    return data as T;
  }
}
