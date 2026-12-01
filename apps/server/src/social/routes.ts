import type { Hono } from 'hono';
import { enqueueTrigger } from '../curator/triggers';
import { z } from 'zod';
import { can } from '@matriarch/shared/permissions';
import type { AppEnv } from '../app';
import { assertCan, requireAuth } from '../auth/middleware';
import { getProject } from '../catalog/projects';
import { httpError } from '../http/errors';
import { projectRoleOf } from '../members/repo';
import { getMemory } from '../memories/store';
import { recomputeHealth } from '../curator/health';
import { listConfirmedFalsePositives, listProjectRuleHits, listRuleHits, markFalsePositive, ruleStats } from '../rules/hits';
import { guardAgentWrite } from '../settings/ai-guard';
import { favorite, favoritesFor, unfavorite } from './favorites';
import { recordFeedback } from './feedback';
import { like, likeStats, unlike } from './likes';
import { ranking } from './ranking';

const FavoriteBody = z.object({ days: z.number().int().min(1).max(365).nullable().optional() });
const FeedbackBody = z.object({ value: z.enum(['useful', 'useless', 'wrong']), reason: z.string().max(2000).optional() });
const RankingQuery = z.object({
  scope: z.enum(['project', 'public', 'all']).default('project'),
  project: z.string().optional(),
  by: z.enum(['likes', 'useful', 'avoided', 'reads']).default('likes'),
  range: z.enum(['week', 'month', 'all']).default('week'),
});

function memoryFor(c: any, perm: 'memory.like' | 'memory.favorite' | 'memory.feedback') {
  const m = getMemory(c.get('deps').db, c.req.param('id'));
  if (!m) httpError(404, 'NOT_FOUND');
  assertCan(c, c.get('member'), perm, m.projectId);
  return m;
}

export function registerSocialRoutes(app: Hono<AppEnv>): void {
  app.post('/api/v1/memories/:id/like', requireAuth, guardAgentWrite, (c) => {
    const { db, now } = c.get('deps');
    const m = memoryFor(c, 'memory.like');
    like(db, c.get('member'), m.id, now());
    return c.json({ likes: likeStats(db, m.id) });
  });
  app.delete('/api/v1/memories/:id/like', requireAuth, guardAgentWrite, (c) => {
    const { db, now } = c.get('deps');
    const m = memoryFor(c, 'memory.like');
    unlike(db, c.get('member'), m.id, now());
    return c.json({ likes: likeStats(db, m.id) });
  });

  app.post('/api/v1/memories/:id/favorite', requireAuth, guardAgentWrite, async (c) => {
    const { db, now } = c.get('deps');
    const raw = await c.req.json().catch(() => ({})); // 旧客户端：无 body 或 {} → 默认 7 天
    const { days } = FavoriteBody.parse(raw ?? {});
    favorite(db, c.get('member'), memoryFor(c, 'memory.favorite').id, now(), days);
    return c.json({ favorite: true });
  });
  app.delete('/api/v1/memories/:id/favorite', requireAuth, guardAgentWrite, (c) => {
    unfavorite(c.get('deps').db, c.get('member'), memoryFor(c, 'memory.favorite').id);
    return c.json({ favorite: false });
  });

  app.get('/api/v1/favorites', requireAuth, (c) => {
    const { db, now } = c.get('deps');
    const project = c.req.query('project');
    if (!project || !getProject(db, project)) httpError(422, 'VALIDATION', 'project 无效');
    assertCan(c, c.get('member'), 'memory.read', project);
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 10) || 10, 1), 100);
    return c.json({ entries: favoritesFor(db, c.get('member'), project, limit, { pushingOnly: c.req.query('pushing') === '1', now: now() }) });
  });

  app.post('/api/v1/memories/:id/feedback', requireAuth, guardAgentWrite, async (c) => {
    const { db, now } = c.get('deps');
    const m = memoryFor(c, 'memory.feedback');
    const body = FeedbackBody.parse(await c.req.json());
    const recorded = recordFeedback(db, c.get('member'), m.id, body.value, body.reason, now());
    // "错误"反馈 → 立即触发一次复审
    if (body.value === 'wrong') enqueueTrigger(db, m.id, `收到"错误"反馈${body.reason?.trim() ? `：${body.reason.trim()}` : ''}`, now());
    return c.json({ recorded });
  });

  // 三期：检查规则命中（问题复现）与误报
  app.get('/api/v1/memories/:id/rule-hits', requireAuth, (c) => {
    const { db } = c.get('deps');
    const m = getMemory(db, c.req.param('id'));
    if (!m) httpError(404, 'NOT_FOUND');
    assertCan(c, c.get('member'), 'memory.read', m.projectId);
    return c.json({ hits: listRuleHits(db, m.id), stats: ruleStats(db, m) });
  });
  app.get('/api/v1/rule-hits', requireAuth, (c) => {
    const { db } = c.get('deps');
    const project = c.req.query('project');
    if (!project || !getProject(db, project)) httpError(422, 'VALIDATION', 'project 无效');
    assertCan(c, c.get('member'), 'memory.read', project);
    return c.json({ hits: listProjectRuleHits(db, project) });
  });
  app.post('/api/v1/memories/:id/rule-hits/:hitId/false-positive', requireAuth, guardAgentWrite, (c) => {
    const { db, now } = c.get('deps');
    const m = memoryFor(c, 'memory.feedback');
    const me = c.get('member');
    // 人类标记即确认；Agent 标记只是"待人确认"的建议（不计入统计、不抑制上报、不导出给 CI）
    const hit = markFalsePositive(db, m.id, c.req.param('hitId'), me);
    if (!hit) httpError(404, 'NOT_FOUND', '命中记录不存在');
    // 确认的误报影响健康分证据项：立即重算
    if (hit.falsePositive) recomputeHealth(db, { ids: [m.id], now: now() });
    return c.json({ hit, confirmed: me.kind === 'human', stats: ruleStats(db, getMemory(db, m.id)!) });
  });
  // 人类确认过的误报位置（rules export 写进规则文件，CI 据此跳过）
  app.get('/api/v1/rule-false-positives', requireAuth, (c) => {
    const { db } = c.get('deps');
    const project = c.req.query('project');
    if (!project || !getProject(db, project)) httpError(422, 'VALIDATION', 'project 无效');
    assertCan(c, c.get('member'), 'memory.read', project);
    return c.json({ items: listConfirmedFalsePositives(db, project) });
  });

  app.get('/api/v1/ranking', requireAuth, (c) => {
    const { db, now } = c.get('deps');
    const me = c.get('member');
    const q = RankingQuery.parse(c.req.query());
    if (q.scope === 'project') {
      if (!q.project || !getProject(db, q.project)) httpError(422, 'VALIDATION', 'project 无效');
      assertCan(c, me, 'memory.read', q.project);
    }
    const items = ranking(db, { scope: q.scope, projectId: q.project, by: q.by, range: q.range }, now());
    const readable = new Map<string, boolean>();
    const ok = (pid: string) => {
      if (!readable.has(pid)) readable.set(pid, can(me, 'memory.read', projectRoleOf(db, me.id, pid)));
      return readable.get(pid)!;
    };
    return c.json({ items: items.filter((i) => ok(i.projectId)) });
  });
}
