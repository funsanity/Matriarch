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
import { getProposal, listProposals } from './proposals';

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

export function registerCuratorRoutes(app: Hono<AppEnv>): void {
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
    return c.json({ proposals: listProposals(db, { projectIds, status, runId }).map((p) => withMemories(db, p)) });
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
}
