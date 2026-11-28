import type { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app';
import { requireAuth } from '../auth/middleware';
import { httpError } from '../http/errors';
import { guardAgentWrite } from '../settings/ai-guard';
import { deleteDraft, loadDraft } from './generate';
import { shareDraft } from './route';

const Edits = z.object({
  typeId: z.string(),
  languageIds: z.array(z.string()),
  tags: z.array(z.string().max(50)).max(20),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(500),
  body: z.object({ problem: z.string(), cause: z.string(), attempts: z.string(), solution: z.string(), verification: z.string(), limits: z.string() }),
  triggers: z.object({ files: z.array(z.string()), errorSignatures: z.array(z.string()), keywords: z.array(z.string()) }),
  appliesTo: z.array(z.object({ pkg: z.string(), range: z.string() })),
  evidence: z.array(z.object({ path: z.string(), lines: z.string().optional(), commit: z.string().optional(), blobSha: z.string().optional() })),
  // 检查规则：null 表示去掉；改写的规则在共享时同样经过校验与自检
  checkRule: z.object({ kind: z.literal('regex'), pattern: z.string(), flags: z.enum(['i', 'm', 'im']).optional(), files: z.array(z.string()), message: z.string() }).nullable(),
}).partial().strict();
const ShareBody = z.object({ edits: Edits.optional(), appendTo: z.string().optional() }).strict();

export function registerShareRoutes(app: Hono<AppEnv>): void {
  app.post('/api/v1/drafts/:id/share', requireAuth, guardAgentWrite, async (c) => {
    const body = ShareBody.parse(await c.req.json().catch(() => ({})));
    return c.json(await shareDraft(c.get('deps'), c.get('member'), c.req.param('id'), body.edits ?? {}, { appendTo: body.appendTo }));
  });

  app.post('/api/v1/drafts/:id/discard', requireAuth, (c) => {
    const { db, now } = c.get('deps');
    const d = loadDraft(db, c.req.param('id'), now());
    if (!d || d.draft.authorId !== c.get('member').id) httpError(404, 'NOT_FOUND');
    deleteDraft(db, d.draft.id);
    return c.json({ ok: true });
  });
}
