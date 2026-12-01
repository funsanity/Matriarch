import type { Hono } from 'hono';
import { can } from '@matriarch/shared/permissions';
import type { AppEnv } from '../app';
import { actorOf } from '../audit/log';
import { requireAuth, requirePerm } from '../auth/middleware';
import { notify } from '../notify/deliver';
import { emitAiResumed, guardAgentWrite, humanOnly } from './ai-guard';
import { httpError } from '../http/errors';
import { deepMerge, getSettings, patchSettings, setAiPaused, setAiRolePaused, SettingsPatch, type Settings } from './store';

/** 护栏设置：抽查、执行模式、AI 限额、健康分阈值。 */
export const HUMAN_ONLY_SETTINGS = ['spotCheck', 'executionMode', 'aiLimits', 'health', 'retrieval'] as const satisfies readonly (keyof Settings)[];

export function registerSettingsRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/settings', requireAuth, (c) => {
    const { db, reranker } = c.get('deps');
    // 模型放置路径是服务器文件系统路径：只给能改设置的管理员
    const rerankModelPath = can(c.get('member'), 'admin.settings', null) ? reranker?.modelPath ?? '' : '';
    return c.json({ settings: getSettings(db), rerankStatus: reranker?.status() ?? 'off', rerankModelPath });
  });

  app.patch('/api/v1/settings', requireAuth, requirePerm('admin.settings'), guardAgentWrite, async (c) => {
    const { db, now } = c.get('deps');
    const patch = SettingsPatch.parse(await c.req.json());
    if (c.get('member').kind !== 'human') {
      // 护栏设置只能由人类修改：AI 不能解除自己的护栏
      const cur = getSettings(db);
      const next = deepMerge(cur, patch);
      const changed = HUMAN_ONLY_SETTINGS.filter((k) => JSON.stringify(next[k]) !== JSON.stringify(cur[k]));
      if (changed.length) httpError(403, 'HUMAN_ONLY', `只有人类可以修改：${changed.join('、')}`);
    }
    const next = patchSettings(db, patch, actorOf(c.get('member')), now());
    // 重排开关同步到重排模型持有者：开启时立即在后台开始加载（不必等第一次检索），关闭会清掉 missing，再开启重试一次
    c.get('deps').reranker?.poll(next.retrieval.rerank);
    return c.json({ settings: next });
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
