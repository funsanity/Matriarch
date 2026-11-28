import type { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app';
import { assertCan, requireAuth } from '../auth/middleware';
import { getProject } from '../catalog/projects';
import { httpError } from '../http/errors';
import { generateDraft, loadDraft } from './generate';
import { takeCaptureQuota } from './quota';

export const CaptureBody = z.object({
  projectId: z.string().min(1),
  source: z.object({ kind: z.enum(['web', 'agent', 'cli', 'ci', 'import']), ref: z.string().max(500) }),
  tool: z.string().max(100).nullable(),
  diff: z.string(),
  session: z.string().optional(),
  agentSummary: z.string().optional(),
  errorText: z.string().optional(),
  commitMessages: z.array(z.string()).max(1000).optional(),
});

export function registerDraftRoutes(app: Hono<AppEnv>): void {
  app.post('/api/v1/drafts', requireAuth, async (c) => {
    const deps = c.get('deps');
    const me = c.get('member');
    const input = CaptureBody.parse(await c.req.json());
    if (!getProject(deps.db, input.projectId)) httpError(404, 'NOT_FOUND');
    assertCan(c, me, 'memory.create', input.projectId);
    takeCaptureQuota(deps, me, input.projectId);
    return c.json({ draft: await generateDraft(deps, me, input) });
  });

  app.get('/api/v1/drafts/:id', requireAuth, (c) => {
    const { db, now } = c.get('deps');
    const d = loadDraft(db, c.req.param('id'), now());
    if (!d || d.draft.authorId !== c.get('member').id) httpError(404, 'NOT_FOUND');
    return c.json({ draft: d.draft });
  });
}
