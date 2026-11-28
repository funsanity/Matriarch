import type { Database } from 'bun:sqlite';
import type { Id } from '@matriarch/shared/types';
import { createApp, type AppDeps } from '../src/app';
import { openDb } from '../src/db/index';
import { seed } from '../src/db/seed';
import { issueToken } from '../src/auth/tokens';

export interface TestServer {
  url: string;
  db: Database;
  deps: AppDeps;
  login(name: string, pw: string): Promise<string>;
  agentToken(agentId: Id): Promise<string>;
  advance(ms: number): void;
  stop(): void;
}

export async function startTestServer(extra: Partial<AppDeps> = {}): Promise<TestServer> {
  const db = openDb(':memory:');
  seed(db);
  let offset = 0;
  const now = () => new Date(Date.now() + offset);
  const deps: AppDeps = { db, now, publicUrl: '', ...extra };
  const app = createApp(deps);
  const server = Bun.serve({ port: 0, fetch: app.fetch });
  const url = `http://localhost:${server.port}`;
  deps.publicUrl = url;
  return {
    url,
    db,
    deps,
    async login(name, pw) {
      const r = await fetch(`${url}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, password: pw }),
      });
      if (r.status !== 200) throw new Error(`login failed ${r.status}`);
      return (await r.json()).token;
    },
    async agentToken(agentId) {
      return issueToken(db, agentId, 'agent', now());
    },
    advance(ms) {
      offset += ms;
    },
    stop() {
      server.stop(true);
      db.close();
    },
  };
}

export function api(s: TestServer, token: string) {
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${s.url}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  return {
    get: (p: string) => call('GET', p),
    post: (p: string, b?: unknown) => call('POST', p, b ?? {}),
    patch: (p: string, b: unknown) => call('PATCH', p, b),
    put: (p: string, b: unknown) => call('PUT', p, b),
    del: (p: string) => call('DELETE', p),
  };
}
