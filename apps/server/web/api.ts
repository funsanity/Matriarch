/** 管理后台的 API 客户端：同源 Cookie 会话；错误抛 HttpError。 */
export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string, public data: any = {}) {
    super(message);
  }
}

export interface Api {
  get<T = any>(path: string): Promise<T>;
  post<T = any>(path: string, body?: unknown): Promise<T>;
  put<T = any>(path: string, body?: unknown): Promise<T>;
  patch<T = any>(path: string, body?: unknown): Promise<T>;
  del<T = any>(path: string): Promise<T>;
  /** 下载二进制文件：返回字节与服务端给出的文件名。 */
  download(path: string): Promise<{ blob: Blob; filename: string }>;
  /** 以原始字节 POST（如上传 xlsx），返回 JSON。 */
  upload<T = any>(path: string, bytes: Blob | ArrayBuffer | Uint8Array): Promise<T>;
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export function createApi(fetchFn: FetchFn = (i, o) => fetch(i, o), base = '/api/v1'): Api {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetchFn(`${base}${path}`, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new HttpError(res.status, data.code ?? 'HTTP', data.message ?? res.statusText, data);
    return data;
  };
  return {
    download: async (path) => {
      const res = await fetchFn(`${base}${path}`, { method: 'GET', credentials: 'same-origin' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new HttpError(res.status, data.code ?? 'HTTP', data.message ?? res.statusText, data);
      }
      const name = /filename="?([^";]+)"?/.exec(res.headers.get('content-disposition') ?? '')?.[1];
      return { blob: await res.blob(), filename: name ?? 'download.xlsx' };
    },
    upload: async (path, bytes) => {
      const res = await fetchFn(`${base}${path}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/octet-stream' },
        body: bytes as BodyInit,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new HttpError(res.status, data.code ?? 'HTTP', data.message ?? res.statusText, data);
      return data;
    },
    get: (p) => call('GET', p),
    post: (p, b) => call('POST', p, b ?? {}),
    put: (p, b) => call('PUT', p, b ?? {}),
    patch: (p, b) => call('PATCH', p, b ?? {}),
    del: (p) => call('DELETE', p),
  };
}

export const qs = (o: Record<string, string | number | undefined | null>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};
