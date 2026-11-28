import type { Hono } from 'hono';
import type { AppEnv } from '../app';
import { actorOf } from '../audit/log';
import { requireAuth, requirePerm } from '../auth/middleware';
import { notify } from '../notify/deliver';
import { emitAiResumed, guardAgentWrite } from './ai-guard';
import { getSettings, patchSettings, setAiPaused, SettingsPatch } from './store';

export function registerSettingsRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/settings', requireAuth, (c) => c.json({ settings: getSettings(c.get('deps').db) }));

  app.patch('/api/v1/settings', requireAuth, requirePerm('admin.settings'), guardAgentWrite, async (c) => {
    const { db, now } = c.get('deps');
    const patch = SettingsPatch.parse(await c.req.json());
    return c.json({ settings: patchSettings(db, patch, actorOf(c.get('member')), now()) });
  });

  app.post('/api/v1/ai/pause', requireAuth, requirePerm('admin.settings'), (c) => {
    const { db, now } = c.get('deps');
    setAiPaused(db, true, actorOf(c.get('member')), now());
    notify(db, 'ai-paused', { exclude: [c.get('member').id], payload: { by: c.get('member').name } }, now());
    return c.json({ aiPaused: true });
  });

  app.post('/api/v1/ai/unpause', requireAuth, requirePerm('ai.unpause'), (c) => {
    const { db, now } = c.get('deps');
    setAiPaused(db, false, actorOf(c.get('member')), now());
    emitAiResumed(db);
    return c.json({ aiPaused: false });
  });
}
