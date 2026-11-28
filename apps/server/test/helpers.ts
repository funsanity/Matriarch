import type { Database } from 'bun:sqlite';
import type { Id } from '@matriarch/shared/types';
import { createApp, type AppDeps } from '../src/app';
import { openDb } from '../src/db/index';
import { seed } from '../src/db/seed';
import { issueToken } from '../src/auth/tokens';
import { getTypeByName } from '../src/catalog/types';
import type { NewMemory } from '../src/memories/store';
import { createRealtime, withRealtime } from '../src/ws';

export interface TestServer {
  url: string;
  db: Database;
  deps: AppDeps;
  login(name: string, pw: string): Promise<string>;
  agentToken(agentId: Id): Promise<string>;
  advance(ms: number): void;
  stop(): void;
}

/** opts.realtime：同时开放 /api/v1/ws（WebSocket 提示）。 */
export async function startTestServer(extra: Partial<AppDeps> = {}, opts: { realtime?: boolean } = {}): Promise<TestServer> {
  const db = openDb(':memory:');
  seed(db);
  let offset = 0;
  const now = () => new Date(Date.now() + offset);
  const deps: AppDeps = { db, now, publicUrl: '', ...extra };
  const app = createApp(deps);
  const rt = opts.realtime ? createRealtime(deps) : null;
  const server = rt ? Bun.serve({ port: 0, fetch: withRealtime(rt, app.fetch), websocket: rt.websocket }) : Bun.serve({ port: 0, fetch: app.fetch });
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

/** 测试用：直接插入一条记忆行（绕过流水线）。 */
export function rawMemory(
  db: Database,
  o: { projectId: string; status?: string; typeId?: string; languageIds?: string[]; authorId?: string; title?: string; summary?: string },
): string {
  const id = `m-${Math.random().toString(36).slice(2)}`;
  const typeId = o.typeId ?? (db.query("select id from memory_types where name = '项目知识'").get() as any).id;
  const authorId = o.authorId ?? (db.query("select id from members where name = 'admin'").get() as any).id;
  const now = new Date().toISOString();
  db.run(
    `insert into memories(id, project_id, type_id, language_ids, title, summary, body, triggers, status, author_id, source, review, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, '{}', '{"files":[],"errorSignatures":[],"keywords":[]}', ?, ?, '{"kind":"web","ref":""}', '{"score":90,"comments":"","model":"fake"}', ?, ?)`,
    [id, o.projectId, typeId, JSON.stringify(o.languageIds ?? []), o.title ?? '标题', o.summary ?? '摘要', o.status ?? 'active', authorId, now, now],
  );
  return id;
}

export function newMemory(s: TestServer, projectId: string, o: Partial<NewMemory> = {}): NewMemory {
  const adminId = (s.db.query("select id from members where name = 'admin'").get() as any).id;
  return {
    projectId,
    typeId: getTypeByName(s.db, '项目知识')!.id,
    languageIds: [],
    tags: ['ui'],
    title: '刘海屏下顶栏按钮被遮挡',
    summary: '顶栏根节点挂 SafeArea 组件',
    body: { problem: '按钮被遮挡', cause: '未挂 SafeArea', attempts: '① 调偏移 → 无效', solution: '挂 SafeArea', verification: 'iPhone 14 真机通过', limits: '' },
    triggers: { files: ['assets/ui/TopBar.ts'], errorSignatures: [], keywords: ['SafeArea'] },
    appliesTo: [],
    status: 'active',
    authorId: adminId,
    tool: 'claude-code',
    source: { kind: 'web', ref: 'abc123' },
    evidence: [{ path: 'assets/ui/TopBar.ts' }],
    review: { score: 90, comments: 'ok', model: 'fake' },
    threadId: null,
    mergedInto: null,
    approvedBy: null,
    expiresAt: null,
    ...o,
  };
}
