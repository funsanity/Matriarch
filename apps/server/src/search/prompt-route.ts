import type { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app';
import { assertCan, requireAuth } from '../auth/middleware';
import { getProject } from '../catalog/projects';
import { httpError } from '../http/errors';
import { getSettings } from '../settings/store';
import { searchMany } from './multi';
import { rerankFor } from './routes';

/** 超过 PROMPT_MAX_CHARS 的提示词截断而不是拒绝（客户端也会先截到 2000）；PROMPT_ACCEPT_MAX_CHARS 只防超大请求体。 */
const PROMPT_ACCEPT_MAX_CHARS = 20_000;
const PROMPT_MAX_CHARS = 2000;
const Body = z.object({
  project: z.string().min(1),
  text: z.string().min(1).max(PROMPT_ACCEPT_MAX_CHARS),
  /** 会话开始时的档位（新客户端才带）；服务端按上限截断。 */
  tier: z.enum(['off', 'split', 'agent']).optional(),
});
const RERANK_DEADLINE_MS = 250;

/**
 * 提示词语义检索。提示词原文只存在于请求体：不进 URL、日志、数据库、审计；
 * 本路由不写 read_logs / audit / events，也不输出 text。
 */
export function registerPromptRecallRoutes(app: Hono<AppEnv>): void {
  app.post('/api/v1/recall/prompt', requireAuth, async (c) => {
    const deps = c.get('deps');
    const { db, embedder } = deps;
    const me = c.get('member');
    const body = Body.parse(await c.req.json().catch(() => ({})));
    if (!getProject(db, body.project)) httpError(422, 'VALIDATION', 'project 无效');
    assertCan(c, me, 'memory.read', body.project);
    if (!getSettings(db).retrieval.promptSemantic) return c.json({ hits: [], mode: 'off' });
    const text = [...body.text].slice(0, PROMPT_MAX_CHARS).join('');
    const r = rerankFor(db, deps, me, RERANK_DEADLINE_MS, body.tier);
    const limit = r.tier === 'off' ? 10 : 20;
    const { hits, mode } = await searchMany(db, { member: me, projectId: body.project, limit }, [text], { embedder, ...r });
    return c.json({ hits, mode });
  });
}
