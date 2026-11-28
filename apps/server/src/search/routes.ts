import type { Database } from 'bun:sqlite';
import type { Hono } from 'hono';
import type { AppEnv } from '../app';
import { assertCan, requireAuth } from '../auth/middleware';
import { getProject } from '../catalog/projects';
import { httpError } from '../http/errors';
import { hybridSearch } from './search';

/** types / languages 参数可为 id 或名称（名称不区分大小写）；未知值保留为不可能匹配的占位，过滤不会因此放宽。 */
function resolveIds(db: Database, table: 'memory_types' | 'languages', values: string[] | undefined): string[] | undefined {
  if (!values?.length) return undefined;
  return [...new Set(values.map((v) => {
    const r = db.query(`select id from ${table} where id = ? or lower(name) = lower(?) order by (id = ?) desc limit 1`).get(v, v.trim(), v) as { id: string } | null;
    return r?.id ?? '';
  }))];
}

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
      typeIds: resolveIds(db, 'memory_types', list('types')),
      languageIds: resolveIds(db, 'languages', list('languages')),
      limit: Math.min(Number(c.req.query('limit') ?? 10), 50),
    }, embedder);
    return c.json({ hits, mode });
  });
}
