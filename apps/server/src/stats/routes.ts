import type { Hono } from 'hono';
import type { AppEnv } from '../app';
import { assertCan, requireAuth } from '../auth/middleware';
import { getProject } from '../catalog/projects';
import { httpError } from '../http/errors';
import { ownedAgents } from '../members/service';
import { stats } from './service';

export function registerStatsRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/stats', requireAuth, (c) => {
    const { db, now } = c.get('deps');
    const me = c.get('member');
    const project = c.req.query('project') || undefined;
    const mine = c.req.query('mine') === '1';
    if (mine && !project) httpError(422, 'VALIDATION', 'mine 需要 project');
    if (project) {
      if (!getProject(db, project)) httpError(404, 'NOT_FOUND');
      assertCan(c, me, 'memory.read', project);
    } else if (!me.isAdmin) {
      httpError(403, 'FORBIDDEN', '全局统计仅管理员可见');
    }
    const sinceRaw = c.req.query('since');
    const since = sinceRaw && !Number.isNaN(Date.parse(sinceRaw)) ? new Date(sinceRaw).toISOString() : new Date(now().getTime() - 7 * 86400_000).toISOString();
    const memberIds = mine ? [me.id, ...ownedAgents(db, me.id).map((a) => a.id)] : undefined;
    return c.json(stats(db, { projectId: project, since, memberIds }));
  });
}
