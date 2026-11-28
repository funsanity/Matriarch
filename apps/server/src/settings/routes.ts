import type { Hono } from 'hono';
import type { AppEnv } from '../app';
import { actorOf } from '../audit/log';
import { requireAuth, requirePerm } from '../auth/middleware';
import { notify } from '../notify/deliver';
import { emitAiResumed, guardAgentWrite, humanOnly } from './ai-guard';
import { getSettings, patchSettings, setAiPaused, setAiRolePaused, SettingsPatch } from './store';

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

  // 抽查护栏暂停的 AI 角色只能由人类恢复
  app.post('/api/v1/ai/roles/:role/unpause', requireAuth, requirePerm('ai.unpause'), humanOnly, (c) => {
    const { db, now } = c.get('deps');
    const role = c.req.param('role');
    if (role !== 'reviewer' && role !== 'type-policy' && role !== 'curator') return c.json({ code: 'VALIDATION', message: '未知角色' }, 422);
    setAiRolePaused(db, role, false, actorOf(c.get('member')), now());
    return c.json({ aiRolePaused: getSettings(db).aiRolePaused });
  });
}
