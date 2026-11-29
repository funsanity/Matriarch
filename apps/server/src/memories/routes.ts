import type { Database } from 'bun:sqlite';
import type { Hono } from 'hono';
import { z } from 'zod';
import { isVerificationMissing } from '@matriarch/shared/verification';
import type { Memory, MemoryStatus } from '@matriarch/shared/types';
import type { AppEnv } from '../app';
import { actorOf } from '../audit/log';
import { mergeMemories, rollbackMemory } from './ops';
import { undo } from '../audit/undo';
import { assertCan, requireAuth } from '../auth/middleware';
import { can } from '@matriarch/shared/permissions';
import { getProject, publicProjectId } from '../catalog/projects';
import { projectRoleOf } from '../members/repo';
import { getType } from '../catalog/types';
import { httpError } from '../http/errors';
import { guardAgentWrite } from '../settings/ai-guard';
import { getSettings } from '../settings/store';
import { favoriteIdsFor, feedbackCounts } from '../social/counts';
import { likeStats } from '../social/likes';
import { validateRule } from '../rules/validate';
import { getMemory, getSnapshot, listMemories, purgeRecycled, setStatus, threadMembers, updateMemory } from './store';

const Body = z.object({
  problem: z.string(), cause: z.string(), attempts: z.string(), solution: z.string(), verification: z.string(), limits: z.string(),
});
const PatchBody = z.object({
  baseVersion: z.number().int().positive(),
  patch: z.object({
    typeId: z.string().optional(),
    languageIds: z.array(z.string()).optional(),
    tags: z.array(z.string()).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    summary: z.string().trim().min(1).max(500).optional(),
    body: Body.optional(),
    triggers: z.object({ files: z.array(z.string()), errorSignatures: z.array(z.string()), keywords: z.array(z.string()) }).optional(),
    appliesTo: z.array(z.object({ pkg: z.string(), range: z.string() })).optional(),
    evidence: z.array(z.object({ path: z.string(), lines: z.string().optional(), commit: z.string().optional(), blobSha: z.string().optional() })).optional(),
    expiresAt: z.string().nullable().optional(),
    // 三期：检查规则（null 去掉；改写须通过 validateRule）
    checkRule: z.unknown().optional(),
  }),
});

const STATUSES: MemoryStatus[] = ['pending', 'active', 'expired', 'merged', 'recycled'];

function loadOr404(c: any, id: string): Memory {
  const m = getMemory(c.get('deps').db, id);
  if (!m) httpError(404, 'NOT_FOUND');
  return m;
}

/** 只有读取权限（访客）的成员只能看已生效的记忆。 */
function activeOnly(c: any, projectId: string): boolean {
  const me = c.get('member');
  return !can(me, 'memory.create', projectRoleOf(c.get('deps').db, me.id, projectId));
}

/** 读取：无权 403；访客读取非生效记忆按不存在处理（404）。 */
function loadReadable(c: any, id: string): Memory {
  const m = loadOr404(c, id);
  assertCan(c, c.get('member'), 'memory.read', m.projectId);
  if (m.status !== 'active' && activeOnly(c, m.projectId)) httpError(404, 'NOT_FOUND');
  return m;
}

/** 整理 AI 最近一次评价（复审记录用）。 */
function curatorVerdictOf(db: Database, id: string): unknown {
  const r = db.query('select curator_verdict from memories where id = ?').get(id) as { curator_verdict: string | null } | null;
  try {
    return r?.curator_verdict ? JSON.parse(r.curator_verdict) : null;
  } catch {
    return null;
  }
}

function isTeamStandard(c: any, m: Memory): boolean {
  return getType(c.get('deps').db, m.typeId)?.name === '团队标准';
}

export function registerMemoryRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/memories', requireAuth, (c) => {
    const { db } = c.get('deps');
    const me = c.get('member');
    const project = c.req.query('project');
    if (!project) httpError(422, 'VALIDATION', 'project 必填');
    if (!getProject(db, project)) httpError(404, 'NOT_FOUND');
    assertCan(c, me, 'memory.read', project);
    const projectIds = [project];
    if (c.req.query('includePublic') === '1') projectIds.push(publicProjectId(db));
    const visitor = projectIds.some((pid) => activeOnly(c, pid));
    const statuses = (c.req.query('status')?.split(',') ?? ['active']).filter((x): x is MemoryStatus => STATUSES.includes(x as MemoryStatus) && (!visitor || x === 'active'));
    const author = c.req.query('author');
    return c.json(listMemories(db, {
      projectIds,
      statuses,
      typeId: c.req.query('type'),
      languageId: c.req.query('language'),
      authorIds: author ? [author] : undefined,
      healthBelow: c.req.query('healthBelow') ? Number(c.req.query('healthBelow')) : undefined,
      sort: c.req.query('sort') === 'health' ? 'health' : 'updated',
      limit: Math.min(Number(c.req.query('limit') ?? 50), 200),
      offset: Number(c.req.query('offset') ?? 0),
    }));
  });

  app.get('/api/v1/memories/:id', requireAuth, (c) => {
    const m = loadReadable(c, c.req.param('id'));
    const { db } = c.get('deps');
    // 问题线：每次经历的点赞，以及整条线的累计（同一个人只算一次）
    const threadLikers = new Set<string>();
    const thread = m.threadId ? threadMembers(db, m.threadId).map((x) => {
      const ls = likeStats(db, x.id);
      for (const l of ls.likers) threadLikers.add(l.id);
      return { id: x.id, title: x.title, createdAt: x.createdAt, status: x.status, likes: ls.total };
    }) : [];
    return c.json({
      memory: m,
      thread,
      threadLikes: threadLikers.size,
      likes: likeStats(db, m.id),
      feedback: feedbackCounts(db, m.id),
      favorite: favoriteIdsFor(db, c.get('member')).has(m.id),
      curatorVerdict: curatorVerdictOf(db, m.id),
    });
  });

  app.get('/api/v1/memories/:id/versions', requireAuth, (c) => {
    const m = loadReadable(c, c.req.param('id'));
    const rows = c.get('deps').db.query('select version, actor, created_at from memory_versions where memory_id = ? order by version desc').all(m.id) as any[];
    return c.json({ versions: rows.map((r) => ({ version: r.version, actor: JSON.parse(r.actor), createdAt: r.created_at })) });
  });

  app.get('/api/v1/memories/:id/versions/:version', requireAuth, (c) => {
    const m = loadReadable(c, c.req.param('id'));
    const version = Number(c.req.param('version'));
    const snapshot = Number.isInteger(version) && version > 0 ? getSnapshot(c.get('deps').db, m.id, version) : null;
    if (!snapshot) httpError(404, 'NOT_FOUND', '版本不存在');
    return c.json({ version, snapshot });
  });

  app.patch('/api/v1/memories/:id', requireAuth, guardAgentWrite, async (c) => {
    const { db, now } = c.get('deps');
    const me = c.get('member');
    const m = loadOr404(c, c.req.param('id'));
    assertCan(c, me, 'memory.edit', m.projectId);
    const { baseVersion, patch } = PatchBody.parse(await c.req.json());
    if (patch.body && isVerificationMissing(patch.body.verification)) httpError(422, 'VERIFICATION_REQUIRED', '验证结果不能为空');
    const { checkRule, ...rest } = patch;
    let rule: Memory['checkRule'] | undefined;
    if (checkRule !== undefined && checkRule !== null) {
      const v = validateRule(checkRule);
      if (!v.ok) httpError(422, 'VALIDATION', v.reason);
      rule = v.rule;
    } else rule = checkRule;
    return c.json({ memory: updateMemory(db, m.id, { ...rest, ...(rule !== undefined ? { checkRule: rule } : {}) }, baseVersion, actorOf(me), now()) });
  });

  app.post('/api/v1/memories/:id/delete', requireAuth, guardAgentWrite, (c) => {
    const { db, now } = c.get('deps');
    const me = c.get('member');
    const m = loadOr404(c, c.req.param('id'));
    assertCan(c, me, 'memory.delete', m.projectId);
    if (isTeamStandard(c, m) && me.kind !== 'human') httpError(403, 'HUMAN_ONLY', '删除团队标准只能由人类执行');
    if (m.status === 'recycled') httpError(409, 'CONFLICT', '已在回收站');
    return c.json({ memory: setStatus(db, m.id, 'recycled', actorOf(me), now(), { action: 'delete' }) });
  });

  app.post('/api/v1/memories/:id/restore', requireAuth, guardAgentWrite, (c) => {
    const { db, now } = c.get('deps');
    const me = c.get('member');
    const m = loadOr404(c, c.req.param('id'));
    assertCan(c, me, 'memory.delete', m.projectId);
    if (m.status !== 'recycled') httpError(409, 'CONFLICT', '不在回收站');
    const before = (db.query('select status_before_delete s from memories where id = ?').get(m.id) as any).s ?? 'active';
    return c.json({ memory: setStatus(db, m.id, before, actorOf(me), now(), { action: 'restore' }) });
  });

  app.post('/api/v1/memories/:id/undo/:auditId', requireAuth, guardAgentWrite, (c) => {
    const { db, now } = c.get('deps');
    const me = c.get('member');
    const m = loadOr404(c, c.req.param('id'));
    assertCan(c, me, 'memory.edit', m.projectId);
    const entry = db.query('select target from audit_log where id = ?').get(c.req.param('auditId')) as any;
    if (!entry || entry.target !== m.id) httpError(404, 'NOT_FOUND');
    undo(db, c.req.param('auditId'), actorOf(me), now());
    return c.json({ memory: getMemory(db, m.id) });
  });

  // 合并：fromIds → merged 指向目标，继承赞（需要 memory.edit 与 memory.delete）
  app.post('/api/v1/memories/:id/merge', requireAuth, guardAgentWrite, async (c) => {
    const { db, now } = c.get('deps');
    const me = c.get('member');
    const to = loadOr404(c, c.req.param('id'));
    assertCan(c, me, 'memory.edit', to.projectId);
    assertCan(c, me, 'memory.delete', to.projectId);
    const { fromIds } = z.object({ fromIds: z.array(z.string()).min(1).max(50) }).parse(await c.req.json());
    if (to.status !== 'active') httpError(409, 'CONFLICT', '只能合并到已生效的记忆');
    const ids = [...new Set(fromIds)];
    if (ids.includes(to.id)) httpError(422, 'VALIDATION', '不能合并到自己');
    const sources = ids.map((id) => loadOr404(c, id));
    for (const m of sources) assertCan(c, me, 'memory.delete', m.projectId);
    const { auditId } = mergeMemories(db, actorOf(me), to.id, ids, { now: now() });
    return c.json({ memory: getMemory(db, to.id), merged: ids, auditId });
  });

  // 回滚：用某个历史版本的内容生成新版本（可撤销）
  app.post('/api/v1/memories/:id/rollback', requireAuth, guardAgentWrite, async (c) => {
    const { db, now } = c.get('deps');
    const me = c.get('member');
    const m = loadOr404(c, c.req.param('id'));
    assertCan(c, me, 'memory.edit', m.projectId);
    if (isTeamStandard(c, m) && me.kind !== 'human') httpError(403, 'HUMAN_ONLY', '修改团队标准只能由人类执行');
    const { version } = z.object({ version: z.number().int().positive() }).parse(await c.req.json());
    const r = rollbackMemory(db, actorOf(me), m.id, version, now());
    return c.json({ memory: r.memory, auditId: r.auditId });
  });

  // 清空回收站：仅人类（recycle.purge）
  app.post('/api/v1/recycle/purge', requireAuth, (c) => {
    const me = c.get('member');
    assertCan(c, me, 'recycle.purge', null);
    const body = c.req.query('project');
    const { db } = c.get('deps');
    // 三期：彻底删除只删数据库与镜像工作区文件，已推送的内容仍在 Git 历史里（系统从不改写历史）
    const mirrored = (db.query(
      `select distinct p.code from memories m join projects p on p.id = m.project_id
       where m.status = 'recycled' ${body ? 'and m.project_id = ?' : ''} and json_extract(p.mirror, '$.mode') in ('local', 'remote') order by p.code`,
    ).all(...(body ? [body] : [])) as { code: string }[]).map((r) => r.code);
    const purged = purgeRecycled(db, body ?? undefined);
    return c.json({ purged, ...(mirrored.length > 0 ? { mirrorWarning: { projects: mirrored } } : {}) });
  });

  app.get('/api/v1/recycle', requireAuth, (c) => {
    const { db } = c.get('deps');
    const me = c.get('member');
    const rows = (db.query("select * from memories where status = 'recycled' order by deleted_at desc limit 200").all() as any[]);
    const visible = rows.filter((r) => {
      try { assertCan(c, me, 'memory.delete', r.project_id); return true; } catch { return false; }
    });
    // 自动删除时间：单条删除的记忆按保留天数计算；随项目删除的跟随项目，不单独清理（null）
    const retentionDays = getSettings(db).recycleRetentionDays;
    const deletedProjects = new Set((db.query('select id from projects where deleted_at is not null').all() as any[]).map((p) => p.id));
    const autoPurgeAt = (r: any) =>
      retentionDays > 0 && r.deleted_at && !deletedProjects.has(r.project_id) ? new Date(Date.parse(r.deleted_at) + retentionDays * 86400_000).toISOString() : null;
    return c.json({
      retentionDays,
      memories: visible.map((r) => ({ id: r.id, projectId: r.project_id, title: r.title, deletedAt: r.deleted_at, autoPurgeAt: autoPurgeAt(r) })),
    });
  });
}
