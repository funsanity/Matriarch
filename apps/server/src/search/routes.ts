import type { Hono } from 'hono';
import type { AppEnv } from '../app';
import { assertCan, requireAuth } from '../auth/middleware';
import { getProject } from '../catalog/projects';
import { httpError } from '../http/errors';
import { hybridSearch } from './search';

export function registerSearchRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/search', requireAuth, async (c) => {
    const { db, embedder } = c.get('deps');
    const me = c.get('member');
    const project = c.req.query('project');
    if (!project || !getProject(db, project)) httpError(422, 'VALIDATION', 'project 无效');
    assertCan(c, me, 'memory.read', project);
    const list = (k: string) => c.req.query(k)?.split(',').filter(Boolean);
    const { hits, mode } = await hybridSearch(db, {
      member: me,
      projectId: project,
      text: c.req.query('q') ?? '',
      typeIds: list('types'),
      languageIds: list('languages'),
      limit: Math.min(Number(c.req.query('limit') ?? 10), 50),
    }, embedder);
    return c.json({ hits, mode });
  });
}
