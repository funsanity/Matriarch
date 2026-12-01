import type { Hono } from 'hono';
import { z } from 'zod';
import type { EventType } from '@matriarch/shared/types';
import type { AppEnv } from '../app';
import { assertCan, requireAuth } from '../auth/middleware';
import { httpError } from '../http/errors';
import { getMemory } from '../memories/store';
import { guardAgentWrite } from '../settings/ai-guard';
import { reportRuleHit } from '../rules/hits';
import { ruleCovers } from '@matriarch/shared/check-rule';
import { listEvents, raiseEvent, resolveEvent } from './service';

const EVENT_TYPES: EventType[] = ['pending-approval', 'possible-duplicate', 'evidence-invalid', 'version-mismatch', 'missed-recall', 'pipeline-failed', 'review-suggestion', 'pit-recurred', 'mirror-failed'];
const ReportBody = z.object({
  type: z.enum(['evidence-invalid', 'version-mismatch', 'missed-recall', 'pit-recurred']),
  memoryId: z.string().min(1),
  payload: z.record(z.unknown()).default({}),
});
const PitPayload = z.object({ file: z.string().trim().min(1).max(500), line: z.number().int().min(1), excerpt: z.string().max(2000).default('') });
const ResolveBody = z.object({ action: z.enum(['approve', 'reject', 'dismiss', 'recycle', 'note', 'apply']), note: z.string().max(2000).optional() });

export function registerEventRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/events', requireAuth, (c) => {
    const type = c.req.query('type') as EventType | undefined;
    if (type && !EVENT_TYPES.includes(type)) httpError(422, 'VALIDATION', '未知事件类型');
    const open = c.req.query('open');
    return c.json({
      events: listEvents(c.get('deps').db, c.get('member'), {
        projectId: c.req.query('project') || undefined,
        type,
        open: open === 'all' ? undefined : open !== '0',
      }),
    });
  });

  // 客户端上报（证据失效 / 版本不适用 / 漏召回）
  app.post('/api/v1/events', requireAuth, async (c) => {
    const { db, now } = c.get('deps');
    const body = ReportBody.parse(await c.req.json());
    const m = getMemory(db, body.memoryId);
    if (!m) httpError(404, 'NOT_FOUND');
    assertCan(c, c.get('member'), 'memory.read', m.projectId);
    // 漏召回会把上报的任务描述与报错交给整理 AI 改写记忆；问题复现会通知作者与维护者并排 AI 复审：都需要能写记忆的角色
    if (body.type === 'missed-recall' || body.type === 'pit-recurred') assertCan(c, c.get('member'), 'memory.create', m.projectId);
    // 问题复现（检查规则命中）：记录命中，每条记忆同时只有一个打开的事件，见 rules/hits
    if (body.type === 'pit-recurred') {
      const hit = PitPayload.parse(body.payload);
      const file = hit.file.replace(/\\/g, '/').replace(/^\.\//, '');
      if (m.checkRule && !ruleCovers(m.checkRule, file)) httpError(422, 'VALIDATION', '上报的文件不在该记忆检查规则的 files 范围内');
      return c.json(reportRuleHit(db, c.get('member'), m, { ...hit, file }, now()));
    }
    const payload = JSON.stringify(body.payload).length > 20_000 ? { truncated: true } : body.payload;
    const id = raiseEvent(db, { type: body.type, projectId: m.projectId, memoryId: m.id, payload: { ...payload, reportedBy: c.get('member').id }, dedupeKey: `${body.type}:${m.id}` }, now());
    return c.json({ id });
  });

  app.post('/api/v1/events/:id/resolve', requireAuth, guardAgentWrite, async (c) => {
    const { db, now } = c.get('deps');
    const body = ResolveBody.parse(await c.req.json());
    return c.json({ event: resolveEvent(db, c.req.param('id'), c.get('member'), body.action, body.note, now()) });
  });
}
