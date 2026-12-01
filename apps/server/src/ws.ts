import type { Database } from 'bun:sqlite';
import type { Server, ServerWebSocket, WebSocketHandler } from 'bun';
import { can } from '@matriarch/shared/permissions';
import type { Id } from '@matriarch/shared/types';
import type { AppDeps } from './app';
import { authenticateToken } from './auth/middleware';
import { getProject, publicProjectId } from './catalog/projects';
import { projectRoleOf } from './members/repo';
import { onMemoryChanged } from './memories/store';
import { getSettings } from './settings/store';

/**
 * 可选的 WebSocket 实时提示（三期，设置 realtime = 'websocket' 时开放）。
 * 只推"有新通知 / 有新同步"两种提示 `{ type }`，从不推内容；客户端收到后照常走 HTTP /sync 拉取。
 * 认证：`Sec-WebSocket-Protocol: matriarch, matriarch.<令牌>`（服务端选定 `matriarch`，不回显令牌），
 * 或无子协议连接后首条消息 `{ type: 'auth', token, project? }`（5 秒内未认证即关闭）。无效 → 拒绝升级 / 关闭 4401。
 */
export const WS_PATH = '/api/v1/ws';
export const WS_PROTOCOL = 'matriarch';
export const WS_CLOSE_UNAUTHENTICATED = 4401;
const AUTH_TIMEOUT_MS = 5000;

export type HintType = 'notification' | 'sync';

interface Conn {
  token: string | null;
  memberId: Id | null;
  projectId: Id | null;
  topics: string[];
  authTimer: ReturnType<typeof setTimeout> | null;
}
type Sock = ServerWebSocket<Conn>;

interface Hub {
  now: () => Date;
  topics: Map<string, Set<Sock>>;
  pending: Map<string, Set<HintType>>;
  scheduled: boolean;
}

const hubs = new WeakMap<Database, Hub>();
export const memberTopic = (id: Id) => `member:${id}`;
export const projectTopic = (id: Id) => `project:${id}`;

/**
 * 发提示：没有订阅者时什么也不做；同一轮事件循环里的重复提示合并为一次，并推迟到当前同步代码（含事务）结束后发出，
 * 保证客户端随后拉取时数据已提交。发出前重新校验每个连接的令牌，失效的关闭（4401）。
 */
export function publishHint(db: Database, topic: string, type: HintType): void {
  const hub = hubs.get(db);
  if (!hub || !hub.topics.get(topic)?.size) return;
  const types = hub.pending.get(topic) ?? new Set<HintType>();
  types.add(type);
  hub.pending.set(topic, types);
  if (hub.scheduled) return;
  hub.scheduled = true;
  setTimeout(() => flush(db, hub), 0);
}

function flush(db: Database, hub: Hub): void {
  hub.scheduled = false;
  const perSock = new Map<Sock, Set<HintType>>();
  for (const [topic, types] of hub.pending) {
    for (const ws of hub.topics.get(topic) ?? []) {
      const set = perSock.get(ws) ?? new Set<HintType>();
      for (const t of types) set.add(t);
      perSock.set(ws, set);
    }
  }
  hub.pending.clear();
  for (const [ws, types] of perSock) {
    if (!ws.data.token || !authenticateToken(db, ws.data.token, hub.now())) {
      unsubscribe(hub, ws);
      ws.close(WS_CLOSE_UNAUTHENTICATED, 'unauthenticated');
      continue;
    }
    for (const type of types) ws.send(JSON.stringify({ type }));
  }
}

function unsubscribe(hub: Hub, ws: Sock): void {
  for (const t of ws.data.topics) hub.topics.get(t)?.delete(ws);
  ws.data.topics = [];
}

function subscribe(db: Database, hub: Hub, ws: Sock): void {
  const topics = [memberTopic(ws.data.memberId!)];
  if (ws.data.projectId) topics.push(projectTopic(ws.data.projectId), projectTopic(publicProjectId(db)));
  for (const t of topics) {
    const set = hub.topics.get(t) ?? new Set<Sock>();
    set.add(ws);
    hub.topics.set(t, set);
  }
  ws.data.topics = topics;
}

type Auth = { ok: true; memberId: Id; projectId: Id | null } | { ok: false; status: number; code: string };

/** 令牌有效、且（指定了项目时）有该项目的读取权限。 */
function authorize(db: Database, now: Date, token: string, projectId: string | null | undefined): Auth {
  const auth = token ? authenticateToken(db, token, now) : null;
  if (!auth) return { ok: false, status: 401, code: 'UNAUTHENTICATED' };
  if (projectId) {
    if (!getProject(db, projectId) || !can(auth.member, 'memory.read', projectRoleOf(db, auth.member.id, projectId))) return { ok: false, status: 403, code: 'FORBIDDEN' };
  }
  return { ok: true, memberId: auth.member.id, projectId: projectId || null };
}

export interface Realtime {
  /** 不是 WebSocket 路径 → null；已升级 → 'upgraded'；拒绝 → 错误响应。 */
  handle(req: Request, server: Server<Conn>): Response | 'upgraded' | null;
  websocket: WebSocketHandler<Conn>;
}

const wiredSync = new WeakSet<Database>();

/** 建立实时提示：每个 db 一个订阅表；记忆变更 → 所在项目 sync 提示（通知投递的提示在 notify/deliver）。 */
export function createRealtime(deps: Pick<AppDeps, 'db' | 'now'>): Realtime {
  const { db } = deps;
  const hub: Hub = hubs.get(db) ?? { now: deps.now, topics: new Map(), pending: new Map(), scheduled: false };
  hubs.set(db, hub);
  if (!wiredSync.has(db)) {
    wiredSync.add(db);
    onMemoryChanged(db, (memory) => publishHint(db, projectTopic(memory.projectId), 'sync'));
  }
  const fail = (status: number, code: string) => Response.json({ code, message: code }, { status });

  return {
    handle(req, server) {
      const url = new URL(req.url);
      if (url.pathname !== WS_PATH) return null;
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return fail(426, 'UPGRADE_REQUIRED');
      if (getSettings(db).realtime !== 'websocket') return fail(409, 'REALTIME_DISABLED');
      const offered = (req.headers.get('sec-websocket-protocol') ?? '').split(',').map((p) => p.trim()).filter(Boolean);
      const tokenProto = offered.find((p) => p.startsWith(`${WS_PROTOCOL}.`));
      const data: Conn = { token: null, memberId: null, projectId: null, topics: [], authTimer: null };
      if (tokenProto !== undefined) {
        const token = tokenProto.slice(WS_PROTOCOL.length + 1);
        const auth = authorize(db, deps.now(), token, url.searchParams.get('project'));
        if (!auth.ok) return fail(auth.status, auth.code);
        Object.assign(data, { token, memberId: auth.memberId, projectId: auth.projectId });
      }
      // 客户端提供了子协议就必须选定其一；优先选不含令牌的 matriarch
      const selected = offered.includes(WS_PROTOCOL) ? WS_PROTOCOL : tokenProto;
      const ok = server.upgrade(req, { data, headers: selected ? { 'Sec-WebSocket-Protocol': selected } : undefined });
      return ok ? 'upgraded' : fail(400, 'UPGRADE_FAILED');
    },
    websocket: {
      open(ws) {
        if (ws.data.memberId) subscribe(db, hub, ws);
        else ws.data.authTimer = setTimeout(() => ws.close(WS_CLOSE_UNAUTHENTICATED, 'unauthenticated'), AUTH_TIMEOUT_MS);
      },
      message(ws, raw) {
        if (ws.data.memberId) return; // 已认证后客户端无需再发消息
        let msg: any = null;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          // 非 JSON 视为认证失败
        }
        const auth = msg?.type === 'auth' && typeof msg.token === 'string' ? authorize(db, deps.now(), msg.token, typeof msg.project === 'string' ? msg.project : null) : null;
        if (!auth?.ok) {
          ws.close(WS_CLOSE_UNAUTHENTICATED, 'unauthenticated');
          return;
        }
        if (ws.data.authTimer) clearTimeout(ws.data.authTimer);
        Object.assign(ws.data, { token: msg.token, memberId: auth.memberId, projectId: auth.projectId, authTimer: null });
        subscribe(db, hub, ws);
      },
      close(ws) {
        if (ws.data.authTimer) clearTimeout(ws.data.authTimer);
        unsubscribe(hub, ws);
      },
    },
  };
}

type FetchFn = (req: Request, server: Server<any>) => Response | Promise<Response>;

/** 在 HTTP 处理前先尝试 WebSocket 升级（升级成功时按 Bun 约定返回 undefined）。 */
export function withRealtime(rt: Realtime, next: FetchFn): FetchFn {
  return (req, server) => {
    const r = rt.handle(req, server);
    if (r === 'upgraded') return undefined as unknown as Response;
    return r ?? next(req, server);
  };
}
