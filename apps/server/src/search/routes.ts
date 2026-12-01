import type { Database } from 'bun:sqlite';
import type { Hono } from 'hono';
import type { AppEnv } from '../app';
import { assertCan, requireAuth } from '../auth/middleware';
import { getProject } from '../catalog/projects';
import { httpError } from '../http/errors';
import { z } from 'zod';
import { getSettings } from '../settings/store';
import { getMemory } from '../memories/store';
import { searchMany, type MultiDeps } from './multi';
import { layerFactor } from './ranking';
import { rerankHits } from './rerank';
import { minTier, type SearchTier } from '@matriarch/shared/types';
import { tierInfo } from './tiers';

/** types / languages 参数可为 id 或名称（名称不区分大小写）；未知值保留为不可能匹配的占位，过滤不会因此放宽。 */
function resolveIds(db: Database, table: 'memory_types' | 'languages', values: string[] | undefined): string[] | undefined {
  if (!values?.length) return undefined;
  return [...new Set(values.map((v) => {
    const r = db.query(`select id from ${table} where id = ? or lower(name) = lower(?) order by (id = ?) desc limit 1`).get(v, v.trim(), v) as { id: string } | null;
    return r?.id ?? '';
  }))];
}

const PostBody = z.object({
  project: z.string().min(1),
  queries: z.array(z.string().min(1).max(500)).min(1).max(4),
  types: z.array(z.string()).optional(),
  languages: z.array(z.string()).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

/** 重排开关开启、请求者有效档位不是低档、且模型已就绪时返回重排回调；否则 undefined（保持原排序）。 */
/**
 * 本次检索的档位与重排。sessionTier：客户端会话开始时记下的档位（新会话生效），按成员上限截断；缺省用当前有效档位。
 */
export function rerankFor(db: Database, deps: AppEnv['Variables']['deps'], member: AppEnv['Variables']['member'], deadlineMs = 1500, sessionTier?: SearchTier): { tier: MultiDeps['tier']; rerank?: MultiDeps['rerank'] } {
  const settings = getSettings(db);
  const info = tierInfo(db, member, settings);
  const tier = sessionTier ? minTier(sessionTier, info.cap) : info.effective;
  deps.reranker?.setEnabled(settings.retrieval.rerank);
  if (!deps.reranker || !settings.retrieval.rerank || tier === 'off') return { tier };
  const reranker = deps.reranker.poll(true);
  if (!reranker) return { tier };
  const factor = (h: { entry: { id: string } }) => {
    const m = getMemory(db, h.entry.id);
    return m ? layerFactor(db, m) : 1;
  };
  return { tier, rerank: (q, hits) => rerankHits(hits, q, reranker, deadlineMs, factor) };
}

export function registerSearchRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/search', requireAuth, async (c) => {
    const deps = c.get('deps');
    const { db, embedder } = deps;
    const me = c.get('member');
    const project = c.req.query('project');
    if (!project || !getProject(db, project)) httpError(422, 'VALIDATION', 'project 无效');
    assertCan(c, me, 'memory.read', project);
    const list = (k: string) => c.req.query(k)?.split(',').filter(Boolean);
    const { hits, mode } = await searchMany(db, {
      member: me,
      projectId: project,
      typeIds: resolveIds(db, 'memory_types', list('types')),
      languageIds: resolveIds(db, 'languages', list('languages')),
      limit: Math.min(Number(c.req.query('limit') ?? 10), 50),
    }, [c.req.query('q') ?? ''], { embedder, ...rerankFor(db, deps, me) });
    return c.json({ hits, mode });
  });

  app.post('/api/v1/search', requireAuth, async (c) => {
    const deps = c.get('deps');
    const { db, embedder } = deps;
    const me = c.get('member');
    const body = PostBody.parse(await c.req.json().catch(() => ({})));
    if (!getProject(db, body.project)) httpError(422, 'VALIDATION', 'project 无效');
    assertCan(c, me, 'memory.read', body.project);
    const { hits, mode } = await searchMany(db, {
      member: me,
      projectId: body.project,
      typeIds: resolveIds(db, 'memory_types', body.types),
      languageIds: resolveIds(db, 'languages', body.languages),
      limit: body.limit ?? 10,
    }, body.queries, { embedder, ...rerankFor(db, deps, me) });
    return c.json({ hits, mode });
  });
}
