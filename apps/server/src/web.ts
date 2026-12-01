import type { Hono } from 'hono';
import type { AppEnv } from './app';
import index from '../web/index.html';
import { withRealtime, type Realtime } from './ws';

/** 前端路由（History API）：这些路径及其子路径回落到管理后台 index.html。 */
export const WEB_PATHS = ['/', '/login', '/memories', '/ranking', '/events', '/reviews', '/spot-checks', '/curator', '/briefs', '/reads', '/transfer', '/audit', '/recycle', '/projects', '/members', '/types', '/languages', '/models', '/notifications', '/settings'];

/** Bun.serve 选项：/api 走 Hono，前端路径返回打包后的 index.html（开发时即时打包，编译后内嵌）；realtime 提供时 /api/v1/ws 可升级为 WebSocket。 */
export function serveOptions(app: Hono<AppEnv>, development = process.env.NODE_ENV !== 'production', realtime?: Realtime) {
  // 写请求可能要等模型生成与审查（数分钟），对它们关闭 Bun 的空闲超时（默认 10 秒会直接断开连接）
  const http = (req: Request, server: { timeout(req: Request, seconds: number): void }) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') server.timeout(req, 0);
    return app.fetch(req, server); // server 作为 env：登录限速取对端 IP
  };
  const api = realtime ? withRealtime(realtime, http as any) : http;
  const routes: Record<string, unknown> = { '/api/*': api };
  for (const p of WEB_PATHS) {
    routes[p] = index;
    if (p !== '/') routes[`${p}/*`] = index;
  }
  return { routes: routes as any, fetch: api as (req: Request, server: any) => Response | Promise<Response>, development, ...(realtime ? { websocket: realtime.websocket } : {}) };
}
