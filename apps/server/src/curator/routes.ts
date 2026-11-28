import type { Hono } from 'hono';
import { z } from 'zod';
import type { Id, Member, Proposal } from '@matriarch/shared/types';
import type { AppEnv } from '../app';
import { actorOf } from '../audit/log';
import { assertCan, assertCanIn, requireAuth } from '../auth/middleware';
import { listProjects } from '../catalog/projects';
import { httpError } from '../http/errors';
import { getMemory } from '../memories/store';
import { guardAgentWrite } from '../settings/ai-guard';
import type { Database } from 'bun:sqlite';
import { applyProposal, rejectProposal } from './apply';
import { briefForReader, getBrief, lastWeekStart, listBriefs, publishBrief } from './brief';
import { cancelCommand, canSeeCommand, confirmCommand, createCommand, listCommands } from './command';
import { getProposal, listProposals } from './proposals';
import { getRun, runFromRow } from './runs';
import { estimateRun, startManualRun } from './scheduler';
import type { ReviewScope } from '@matriarch/shared/types';

const STATUSES = ['proposed', 'applied', 'rejected', 'undone', 'stale'] as const;

/** 带上记忆标题，便于列表展示。 */
export function withMemories(db: Database, p: Proposal) {
  return {
    ...p,
    memories: p.memoryIds.map((id) => {
      const m = getMemory(db, id);
      return { id, title: m?.title ?? '（已不存在）', status: m?.status ?? null, version: m?.version ?? null };
    }),
  };
}

function canResolve(db: Database, me: Member, projectId: Id): boolean {
  try {
    assertCanIn(db, me, 'event.resolve', projectId);
    return true;
  } catch {
    return false;
  }
}

function loadProposal(c: any): Proposal {
  const { db } = c.get('deps');
  const p = getProposal(db, c.req.param('id'));
  if (!p) httpError(404, 'NOT_FOUND');
  assertCan(c, c.get('member'), 'event.resolve', p.projectId);
  return p;
}

const ScopeBody = z.object({
  projectId: z.string().optional(),
  typeId: z.string().optional(),
  healthBelow: z.number().int().min(0).max(101).optional(),
  ids: z.array(z.string()).max(500).optional(),
}).strict();

/** 复审范围的权限：圈定的记忆所在项目都需要 event.resolve；不限项目时需要管理员。返回补全了 projectId 的范围。 */
function authorizeScope(c: any, scope: ReviewScope): ReviewScope {
  const { db } = c.get('deps');
  const me = c.get('member') as Member;
  if (scope.ids?.length) {
    const projects = new Set<Id>();
    for (const id of scope.ids) {
      const m = getMemory(db, id);
      if (!m) httpError(404, 'NOT_FOUND', `记忆不存在：${id}`);
      projects.add(m.projectId);
    }
    for (const p of projects) assertCan(c, me, 'event.resolve', p);
    return { ...scope, projectId: scope.projectId ?? [...projects][0] };
  }
  if (scope.projectId) assertCan(c, me, 'event.resolve', scope.projectId);
  else assertCan(c, me, 'admin.settings', null);
  return scope;
}

function queryScope(c: any): ReviewScope {
  const q = (k: string) => c.req.query(k) || undefined;
  return ScopeBody.parse({
    projectId: q('project'),
    typeId: q('type'),
    healthBelow: q('healthBelow') !== undefined ? Number(q('healthBelow')) : undefined,
    ids: q('ids')?.split(',').filter(Boolean),
  });
}

function canSeeRun(db: Database, me: Member, projectId: Id | undefined): boolean {
  return projectId ? canResolve(db, me, projectId) : me.isAdmin;
}

export function registerCuratorRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/reviews/estimate', requireAuth, (c) => {
    const scope = authorizeScope(c, queryScope(c));
    return c.json(estimateRun(c.get('deps').db, scope));
  });

  app.post('/api/v1/reviews', requireAuth, guardAgentWrite, async (c) => {
    const body = z.object({ scope: ScopeBody }).parse(await c.req.json());
    const scope = authorizeScope(c, body.scope);
    const { run, done } = startManualRun(c.get('deps'), c.get('member'), scope);
    if (c.req.query('wait') === '1') return c.json({ run: await done });
    done.catch((err) => console.error('review run failed', err));
    return c.json({ run });
  });

  app.get('/api/v1/reviews', requireAuth, (c) => {
    const { db } = c.get('deps');
    const me = c.get('member');
    const project = c.req.query('project');
    if (project) assertCan(c, me, 'event.resolve', project);
    const rows = (db.query('select * from review_runs order by started_at desc, id desc limit 200').all() as any[]).map(runFromRow);
    const runs = rows.filter((r) => (project ? r.scope.projectId === project : canSeeRun(db, me, r.scope.projectId)));
    return c.json({ runs: runs.slice(0, Math.min(Number(c.req.query('limit') ?? 50), 200)) });
  });

  app.get('/api/v1/reviews/:id', requireAuth, (c) => {
    const { db } = c.get('deps');
    const run = getRun(db, c.req.param('id'));
    if (!run || !canSeeRun(db, c.get('member'), run.scope.projectId)) httpError(404, 'NOT_FOUND');
    return c.json({ run, proposals: listProposals(db, { runId: run.id }).map((p) => withMemories(db, p)) });
  });

  app.get('/api/v1/proposals', requireAuth, (c) => {
    const { db } = c.get('deps');
    const me = c.get('member');
    const project = c.req.query('project');
    const status = c.req.query('status') as (typeof STATUSES)[number] | undefined;
    if (status && !STATUSES.includes(status)) httpError(422, 'VALIDATION', '未知状态');
    let projectIds: Id[];
    if (project) {
      assertCan(c, me, 'event.resolve', project);
      projectIds = [project];
    } else {
      projectIds = listProjects(db).map((p) => p.id).filter((id) => canResolve(db, me, id));
    }
    const runId = c.req.query('run') || undefined;
    const memoryId = c.req.query('memory') || undefined;
    const list = listProposals(db, { projectIds, status, runId }).filter((p) => !memoryId || p.memoryIds.includes(memoryId));
    return c.json({ proposals: list.map((p) => withMemories(db, p)) });
  });

  app.post('/api/v1/proposals/:id/apply', requireAuth, guardAgentWrite, (c) => {
    const { db, now } = c.get('deps');
    const p = loadProposal(c);
    return c.json({ proposal: withMemories(db, applyProposal(db, p, actorOf(c.get('member')), now())) });
  });

  app.post('/api/v1/proposals/:id/reject', requireAuth, guardAgentWrite, async (c) => {
    const { db, now } = c.get('deps');
    const p = loadProposal(c);
    const body = z.object({ note: z.string().max(2000).optional() }).parse(await c.req.json().catch(() => ({})));
    return c.json({ proposal: withMemories(db, rejectProposal(db, p, actorOf(c.get('member')), body.note, now())) });
  });

  registerBriefRoutes(app);
  registerCommandRoutes(app);
}

/** 简报：管理员与任一项目的维护者可看。 */
function assertCanSeeBriefs(db: Database, me: Member): void {
  if (!me.isAdmin && !listProjects(db).some((p) => canResolve(db, me, p.id))) httpError(403, 'FORBIDDEN', '简报仅管理员与维护者可见');
}

function registerBriefRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/briefs', requireAuth, (c) => {
    const { db } = c.get('deps');
    const me = c.get('member');
    assertCanSeeBriefs(db, me);
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 52) || 52, 1), 200);
    return c.json({ briefs: listBriefs(db, limit).map((x) => briefForReader(db, me, x)).map((b) => ({ ...b, text: [...b.text].length > 200 ? `${[...b.text].slice(0, 200).join('')}…` : b.text })) });
  });

  app.get('/api/v1/briefs/:id', requireAuth, (c) => {
    const { db } = c.get('deps');
    assertCanSeeBriefs(db, c.get('member'));
    const brief = getBrief(db, c.req.param('id'));
    if (!brief) httpError(404, 'NOT_FOUND');
    return c.json({ brief: briefForReader(db, c.get('member'), brief) });
  });

  app.post('/api/v1/briefs/run', requireAuth, guardAgentWrite, async (c) => {
    const deps = c.get('deps');
    assertCan(c, c.get('member'), 'admin.settings', null);
    return c.json({ brief: await publishBrief(deps, lastWeekStart(deps.now())) });
  });
}

/** 对整理 AI 说：预览 → 确认 / 取消。 */
function registerCommandRoutes(app: Hono<AppEnv>): void {
  app.post('/api/v1/curator/commands', requireAuth, guardAgentWrite, async (c) => {
    const deps = c.get('deps');
    const body = z.object({ text: z.string().trim().min(1).max(2000), projectId: z.string().min(1).optional() }).parse(await c.req.json());
    const r = await createCommand(deps, c.get('member'), body);
    return c.json({ command: r.command, proposals: r.proposals.map((p) => withMemories(deps.db, p)), reply: r.reply });
  });

  app.post('/api/v1/curator/commands/:id/confirm', requireAuth, guardAgentWrite, (c) => {
    const deps = c.get('deps');
    const r = confirmCommand(deps, c.get('member'), c.req.param('id'));
    return c.json({ command: r.command, proposals: r.proposals.map((p) => withMemories(deps.db, p)), ...(r.error ? { error: r.error } : {}) });
  });

  app.post('/api/v1/curator/commands/:id/cancel', requireAuth, guardAgentWrite, (c) => {
    const deps = c.get('deps');
    const r = cancelCommand(deps, c.get('member'), c.req.param('id'));
    return c.json({ command: r.command, proposals: r.proposals.map((p) => withMemories(deps.db, p)) });
  });

  app.get('/api/v1/curator/commands', requireAuth, (c) => {
    const { db } = c.get('deps');
    const me = c.get('member');
    const project = c.req.query('project') || undefined;
    if (project) assertCan(c, me, 'event.resolve', project);
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100) || 100, 1), 200);
    return c.json({ commands: listCommands(db, { projectId: project, limit }).filter((x) => canSeeCommand(db, me, x)) });
  });
}
