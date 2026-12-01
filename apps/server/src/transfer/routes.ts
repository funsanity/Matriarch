import type { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app';
import { requireAuth } from '../auth/middleware';
import { getProject } from '../catalog/projects';
import { httpError } from '../http/errors';
import { exportWorkbook, requireHumanAdmin } from './export';
import { applyImport, ImportBlockedError, ImportRowError, previewForClient, previewImport, readBodyLimited } from './import';

const ApplyBody = z.object({
  token: z.string().min(1).max(200),
  createProjects: z.boolean().optional(),
  createCatalog: z.boolean().optional(),
  overwriteConflicts: z.boolean().optional(),
});

export function registerTransferRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/transfer/export', requireAuth, async (c) => {
    requireHumanAdmin(c);
    const { db, now } = c.get('deps');
    const projectIds = [...new Set((c.req.query('projects') ?? '').split(',').map((s) => s.trim()).filter(Boolean))];
    const includePublic = c.req.query('includePublic') === '1';
    if (!projectIds.length && !includePublic) httpError(422, 'VALIDATION', '请至少选择一个项目');
    for (const id of projectIds) if (!getProject(db, id)) httpError(422, 'VALIDATION', `项目不存在：${id}`);
    const lang = c.req.query('lang') === 'en' ? 'en' : 'zh';
    const bytes = await exportWorkbook(db, { projectIds, includePublic, lang });
    return new Response(bytes as unknown as BodyInit, {
      headers: {
        'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'content-disposition': `attachment; filename="matriarch-knowledge-${now().toISOString().slice(0, 10)}.xlsx"`,
      },
    });
  });

  /** 导入预览：请求体为原始 xlsx 字节（content-type 任意）；不改任何数据。 */
  app.post('/api/v1/transfer/import/preview', requireAuth, async (c) => {
    requireHumanAdmin(c);
    const { db, now } = c.get('deps');
    const bytes = await readBodyLimited(c.req.raw);
    return c.json(previewForClient(await previewImport(db, bytes, c.get('member'), now())));
  });

  /** 执行导入：按预览令牌执行；422 PREVIEW_HAS_ERRORS 时响应带 rows（仍有问题的行）。 */
  app.post('/api/v1/transfer/import/apply', requireAuth, async (c) => {
    requireHumanAdmin(c);
    const { db, now } = c.get('deps');
    const body = ApplyBody.parse(await c.req.json());
    const opts = { createProjects: !!body.createProjects, createCatalog: !!body.createCatalog, overwriteConflicts: !!body.overwriteConflicts };
    try {
      return c.json(applyImport(db, body.token, opts, c.get('member'), now()));
    } catch (e) {
      if (e instanceof ImportBlockedError) return c.json({ code: e.code, message: e.message, rows: e.rows }, 422);
      if (e instanceof ImportRowError) return c.json({ code: e.code, message: e.message, sheet: e.sheet, row: e.row, detail: e.detail }, e.status as 409 | 422 | 500);
      throw e;
    }
  });
}
