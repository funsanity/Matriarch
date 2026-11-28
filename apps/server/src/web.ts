import type { Hono } from 'hono';
import type { AppEnv } from './app';
import index from '../web/index.html';

/** 前端路由（History API）：这些路径及其子路径回落到管理后台 index.html。 */
export const WEB_PATHS = ['/', '/login', '/memories', '/ranking', '/events', '/reads', '/audit', '/recycle', '/projects', '/members', '/types', '/languages', '/models', '/notifications', '/settings'];

/** Bun.serve 选项：/api 走 Hono，前端路径返回打包后的 index.html（开发时即时打包，编译后内嵌）。 */
export function serveOptions(app: Hono<AppEnv>, development = process.env.NODE_ENV !== 'production') {
  const routes: Record<string, unknown> = { '/api/*': (req: Request) => app.fetch(req) };
  for (const p of WEB_PATHS) {
    routes[p] = index;
    if (p !== '/') routes[`${p}/*`] = index;
  }
  return { routes: routes as any, fetch: (req: Request) => app.fetch(req), development };
}
