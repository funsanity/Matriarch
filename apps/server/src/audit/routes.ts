import type { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAuth, requirePerm } from '../auth/middleware';
import { listAudit } from './log';

export function registerAuditRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/audit', requireAuth, requirePerm('admin.settings'), (c) =>
    c.json({
      entries: listAudit(c.get('deps').db, {
        target: c.req.query('target'),
        actorKind: c.req.query('actorKind'),
        limit: Math.min(Number(c.req.query('limit') ?? 100), 500),
        offset: Number(c.req.query('offset') ?? 0),
      }),
    }),
  );
}
