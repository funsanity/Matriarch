import type { Binding } from '../config/binding';
import type { Profile } from '../config/profiles';
import { RecallIndex } from './recall-index';
import { syncOnce } from './sync';

/**
 * 可选的 WebSocket 实时提示（三期）。服务端设置 realtime = 'websocket' 时，员工端在后台保持一条连接，
 * 收到 `{ type: 'notification' | 'sync' }` 提示立即走 HTTP 同步；连接断开（令牌失效、服务端重启、网络中断）时
 * 回到 pollSeconds（默认 30 秒）轮询，并按 1s…60s 指数退避重连。提示不带内容，通知不会因此丢失：
 * 每次连上先补拉一次，连着时也有低频兜底轮询；同步按游标增量拉取，通知按 id 去重。
 */
export const WS_PATH = '/api/v1/ws';
export const WS_PROTOCOL = 'matriarch';
export const MIN_BACKOFF_MS = 1000;
export const MAX_BACKOFF_MS = 60_000;
/** 连接正常时的兜底轮询间隔（防止半开连接漏掉提示）。 */
export const SAFETY_POLL_MS = 300_000;

export type HintType = 'notification' | 'sync';
export interface RealtimeHint {
  type: HintType;
}

export interface RealtimeConnection {
  readonly connected: boolean;
  close(): void;
}

/** 第 attempt 次（从 0 起）重连前的等待：min·2^attempt，封顶 max。 */
export function backoffDelay(attempt: number, minMs = MIN_BACKOFF_MS, maxMs = MAX_BACKOFF_MS): number {
  return Math.min(maxMs, minMs * 2 ** Math.min(attempt, 30));
}

export interface ConnectOptions {
  /** 订阅该项目（及公共知识库）的 sync 提示；不给则只收本人的通知提示。 */
  projectId?: string | null;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** 连上 / 断开时回调（未连上就失败的尝试不回调）。 */
  onState?(connected: boolean): void;
  /** 每次发起连接时回调（测试观察退避用）。 */
  onAttempt?(): void;
}

const unref = (t: ReturnType<typeof setTimeout>) => ((t as { unref?: () => void }).unref?.(), t);

/** 建立实时提示连接：令牌经子协议 `matriarch.<令牌>` 认证；断开后按指数退避自动重连，直到 close()。 */
export function connectRealtime(profile: Pick<Profile, 'server' | 'token'>, onHint: (h: RealtimeHint) => void, opts: ConnectOptions = {}): RealtimeConnection {
  const base = profile.server.replace(/\/+$/, '').replace(/^http/i, 'ws');
  const url = `${base}${WS_PATH}${opts.projectId ? `?project=${encodeURIComponent(opts.projectId)}` : ''}`;
  let ws: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let connected = false;
  let closed = false;

  const retry = () => {
    if (closed) return;
    timer = unref(setTimeout(open, backoffDelay(attempt++, opts.minBackoffMs, opts.maxBackoffMs)));
  };
  function open() {
    timer = null;
    if (closed) return;
    opts.onAttempt?.();
    let sock: WebSocket;
    try {
      sock = new WebSocket(url, [WS_PROTOCOL, `${WS_PROTOCOL}.${profile.token}`]);
    } catch {
      retry();
      return;
    }
    ws = sock;
    sock.onopen = () => {
      attempt = 0;
      connected = true;
      opts.onState?.(true);
    };
    sock.onmessage = (e) => {
      try {
        const m = JSON.parse(String(e.data));
        if (m?.type === 'notification' || m?.type === 'sync') onHint({ type: m.type });
      } catch {
        // 非提示消息忽略
      }
    };
    sock.onclose = () => {
      const was = connected;
      connected = false;
      ws = null;
      if (was) opts.onState?.(false);
      retry();
    };
  }
  open();
  return {
    get connected() {
      return connected;
    },
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      connected = false;
      try {
        ws?.close();
      } catch {
        // 已关闭
      }
      ws = null;
    },
  };
}

export interface SyncOutcome {
  /** 本次拉到的通知 id。 */
  ids?: string[];
  /** 服务端当前的提示方式。 */
  realtime?: 'poll' | 'websocket';
}

export interface SyncControllerOptions {
  sync(): Promise<SyncOutcome>;
  /** 服务端为 websocket 时建立连接。 */
  connect(onHint: (h: RealtimeHint) => void, onState: (connected: boolean) => void): RealtimeConnection;
  /** 未连接时的轮询间隔（秒）。 */
  pollSeconds(): number;
  /** 已连接时的兜底轮询间隔（毫秒）。 */
  safetyMs?: number;
  /** start() 后第一次同步的延迟（毫秒，默认 1000）。 */
  firstDelayMs?: number;
  /** 新通知（按 id 去重，同一 id 只报一次）。 */
  onNotifications?(ids: string[]): void;
}

export interface SyncController {
  start(): void;
  stop(): void;
  /** 立即同步；同步进行中再触发只在结束后补一次（多次提示合并）。 */
  trigger(): Promise<void>;
  /** 下一次定时同步的间隔：已连接 → 兜底间隔；否则 pollSeconds。 */
  nextDelayMs(): number;
  readonly mode: 'poll' | 'websocket';
  readonly connected: boolean;
}

const SEEN_MAX = 2000;

/** 后台同步调度：轮询 + 可选 WebSocket 提示（与文件系统、网络无关，便于测试）。 */
export function createSyncController(o: SyncControllerOptions): SyncController {
  let mode: 'poll' | 'websocket' = 'poll';
  let conn: RealtimeConnection | null = null;
  let running: Promise<void> | null = null;
  let dirty = false;
  let started = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const seen = new Set<string>();

  const nextDelayMs = () => (conn?.connected ? (o.safetyMs ?? SAFETY_POLL_MS) : Math.max(0.05, o.pollSeconds() || 30) * 1000);

  const schedule = (delay = nextDelayMs()) => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!started) return;
    timer = unref(setTimeout(() => {
      timer = null;
      trigger().catch(() => {});
    }, delay));
  };

  const handle = (r: SyncOutcome) => {
    const fresh = (r.ids ?? []).filter((id) => !seen.has(id));
    for (const id of fresh) seen.add(id);
    if (seen.size > SEEN_MAX) for (const id of [...seen].slice(0, seen.size - SEEN_MAX)) seen.delete(id);
    if (fresh.length) o.onNotifications?.(fresh);
    if (r.realtime) mode = r.realtime;
    if (mode === 'websocket' && !conn && !stopped) {
      conn = o.connect(
        () => {
          trigger().catch(() => {});
        },
        (up) => {
          if (up) trigger().catch(() => {}); // 连上（含重连）先补拉断开期间的变化
          else schedule(); // 断开：回到轮询
        },
      );
    } else if (mode === 'poll' && conn) {
      conn.close();
      conn = null;
    }
  };

  function trigger(): Promise<void> {
    if (running) {
      dirty = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          dirty = false;
          try {
            handle(await o.sync());
          } catch {
            // 离线：下次再试
          }
        } while (dirty);
      } finally {
        running = null;
        schedule();
      }
    })();
    return running;
  }

  return {
    start() {
      if (started) return;
      started = true;
      schedule(o.firstDelayMs ?? 1000);
    },
    stop() {
      started = false;
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      conn?.close();
      conn = null;
    },
    trigger,
    nextDelayMs,
    get mode() {
      return mode;
    },
    get connected() {
      return conn?.connected ?? false;
    },
  };
}

export interface BackgroundSyncOptions extends Partial<Pick<SyncControllerOptions, 'sync' | 'pollSeconds' | 'safetyMs' | 'firstDelayMs' | 'onNotifications'>> {
  minBackoffMs?: number;
  maxBackoffMs?: number;
}

/** 员工端后台同步（MCP 进程）：按服务端设置在轮询与 WebSocket 提示之间切换。 */
export function startBackgroundSync(binding: Binding, opts: BackgroundSyncOptions = {}): SyncController {
  const index = () => {
    try {
      return RecallIndex.load(binding.project);
    } catch {
      return null;
    }
  };
  const ctl = createSyncController({
    sync: opts.sync ?? (() => syncOnce(binding)),
    pollSeconds: opts.pollSeconds ?? (() => index()?.pollSeconds ?? 30),
    safetyMs: opts.safetyMs,
    firstDelayMs: opts.firstDelayMs,
    onNotifications: opts.onNotifications,
    connect: (onHint, onState) =>
      connectRealtime(binding.profile, onHint, { projectId: index()?.projectId ?? null, onState, minBackoffMs: opts.minBackoffMs, maxBackoffMs: opts.maxBackoffMs }),
  });
  ctl.start();
  return ctl;
}
