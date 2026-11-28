/** 员工端网页的 API：/local/*（本机能力）与 /local/api/*（代理到服务端）。每个请求带启动令牌。 */
export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export interface Api {
  get<T = any>(path: string): Promise<T>;
  post<T = any>(path: string, body?: unknown): Promise<T>;
  put<T = any>(path: string, body?: unknown): Promise<T>;
  patch<T = any>(path: string, body?: unknown): Promise<T>;
  del<T = any>(path: string): Promise<T>;
}

export interface LocalClient {
  /** 服务端 API（经本地代理）。 */
  server: Api;
  /** 本机能力：diff、会话、个人记忆、消息中心、证据核对、跳转后台。 */
  local: Api;
}

const TOKEN_KEY = 'matriarch.local.token';

/** 从 URL 片段 #t=<令牌> 取启动令牌（取后从地址栏抹掉），否则用本标签页已保存的。 */
export function takeToken(): string {
  const m = window.location.hash.match(/[#&]t=([\w-]+)/);
  if (m) {
    try {
      sessionStorage.setItem(TOKEN_KEY, m[1]!);
    } catch {
      // 隐私模式：仅本次有效
    }
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    return m[1]!;
  }
  try {
    return sessionStorage.getItem(TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

function make(base: string, token: string, fetchFn: FetchFn): Api {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetchFn(`${base}${path}`, {
      method,
      headers: { 'x-matriarch-local': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new HttpError(res.status, data.code ?? 'HTTP', data.message ?? res.statusText);
    return data;
  };
  return {
    get: (p) => call('GET', p),
    post: (p, b) => call('POST', p, b ?? {}),
    put: (p, b) => call('PUT', p, b ?? {}),
    patch: (p, b) => call('PATCH', p, b ?? {}),
    del: (p) => call('DELETE', p),
  };
}

export function createLocalClient(token: string, fetchFn: FetchFn = (i, o) => fetch(i, o)): LocalClient {
  return { server: make('/local/api', token, fetchFn), local: make('/local', token, fetchFn) };
}

export const qs = (o: Record<string, string | number | undefined | null>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
