import type { Hono } from 'hono';
import type { AppEnv } from '../app';
import { assertCan, requireAuth } from '../auth/middleware';
import { getProject } from '../catalog/projects';
import { httpError } from '../http/errors';
import { CaptureBody } from './drafts-routes';
import { runCapture } from './queue';
import { captureQuota, takeCaptureQuota } from './quota';

export function registerCaptureRoutes(app: Hono<AppEnv>): void {
  app.post('/api/v1/capture', requireAuth, async (c) => {
    const deps = c.get('deps');
    const me = c.get('member');
    const input = CaptureBody.parse(await c.req.json());
    if (!getProject(deps.db, input.projectId)) httpError(404, 'NOT_FOUND');
    assertCan(c, me, 'memory.create', input.projectId);
    takeCaptureQuota(deps, me, input.projectId);
    return c.json(await runCapture(deps, me, input));
  });

  app.get('/api/v1/capture/quota', requireAuth, (c) => {
    const deps = c.get('deps');
    const project = c.req.query('project');
    if (!project || !getProject(deps.db, project)) httpError(404, 'NOT_FOUND');
    return c.json(captureQuota(deps, c.get('member'), project));
  });
}
