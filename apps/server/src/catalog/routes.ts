import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app';
import { requireAuth, requirePerm } from '../auth/middleware';
import { httpError } from '../http/errors';
import { projectRoleOf } from '../members/repo';
import { guardAgentWrite } from '../settings/ai-guard';
import { actorOf } from '../audit/log';
import { enableMirror, getMirrorConfig, mirrorStatus, resyncMirror } from '../mirror/service';
import { createLanguage, deleteLanguage, listLanguages, renameLanguage } from './languages';
import {
  createProject, deleteProject, getProject, getProjectRoles, listProjects, restoreProject, setProjectRoles, updateProject,
} from './projects';
import { CATALOG_NAME_MAX, PROJECT_CODE_RE, PROJECT_NAME_MAX } from './validate';
import { createType, deleteType, getType, listTypes, updateType } from './types';

const ProjectBody = z.object({
  code: z.string().trim().regex(PROJECT_CODE_RE),
  name: z.string().trim().min(1).max(PROJECT_NAME_MAX),
  repoUrl: z.string().max(500).optional(),
  mainBranch: z.string().max(100).optional(),
});
const ProjectPatch = z.object({
  name: z.string().trim().min(1).max(PROJECT_NAME_MAX).optional(),
  repoUrl: z.string().max(500).nullable().optional(),
  mainBranch: z.string().max(100).optional(),
});
const MirrorBody = z.object({
  mode: z.enum(['off', 'local', 'remote']),
  url: z.string().max(500).nullable().optional(),
  branch: z.string().max(100).nullable().optional(),
});
const RolesBody = z.object({
  roles: z.array(z.object({ memberId: z.string(), role: z.enum(['maintainer', 'member', 'visitor']) })),
});
const TypeBody = z.object({
  name: z.string().trim().min(1).max(CATALOG_NAME_MAX),
  threshold: z.number().int().min(0).max(100).optional(),
  approval: z.enum(['human', 'approver', 'auto']),
  expireDays: z.number().int().positive().nullable().optional(),
});
const LangBody = z.object({ name: z.string().trim().min(1).max(CATALOG_NAME_MAX) });

export function registerCatalogRoutes(app: Hono<AppEnv>): void {
  const adminProjects = [requireAuth, requirePerm('admin.projects'), guardAgentWrite] as const;
  const adminCatalog = [requireAuth, requirePerm('admin.catalog'), guardAgentWrite] as const;

  app.get('/api/v1/projects', requireAuth, (c) => {
    const { db } = c.get('deps');
    const me = c.get('member');
    if (c.req.query('deleted') === '1') {
      if (!me.isAdmin) httpError(403, 'FORBIDDEN');
      return c.json({ projects: listProjects(db, { deleted: true }) });
    }
    const projects = listProjects(db).filter((p) => me.isAdmin || projectRoleOf(db, me.id, p.id) !== null);
    return c.json({ projects });
  });
  app.post('/api/v1/projects', ...adminProjects, async (c) => {
    const { db, now } = c.get('deps');
    return c.json({ project: createProject(db, ProjectBody.parse(await c.req.json()), now()) });
  });
  app.patch('/api/v1/projects/:id', ...adminProjects, async (c) =>
    c.json({ project: updateProject(c.get('deps').db, c.req.param('id'), ProjectPatch.parse(await c.req.json())) }),
  );
  app.delete('/api/v1/projects/:id', ...adminProjects, (c) => {
    const { db, now } = c.get('deps');
    deleteProject(db, c.req.param('id'), now());
    return c.json({ ok: true });
  });
  app.post('/api/v1/projects/:id/restore', ...adminProjects, (c) => {
    const { db, now } = c.get('deps');
    return c.json({ project: restoreProject(db, c.req.param('id'), now()) });
  });
  app.get('/api/v1/projects/:id/roles', requireAuth, (c) => {
    const { db } = c.get('deps');
    const me = c.get('member');
    const id = c.req.param('id');
    if (!getProject(db, id)) httpError(404, 'NOT_FOUND');
    if (!me.isAdmin && projectRoleOf(db, me.id, id) === null) httpError(403, 'FORBIDDEN');
    return c.json({ roles: getProjectRoles(db, id) });
  });
  app.put('/api/v1/projects/:id/roles', ...adminProjects, async (c) =>
    c.json({ roles: setProjectRoles(c.get('deps').db, c.req.param('id'), RolesBody.parse(await c.req.json()).roles) }),
  );

  // 三期：记忆 Git 镜像。设置与重新同步只能人类管理员；状态对项目成员（含其 Agent）只读可见。
  const humanOnly = (c: Context<AppEnv>) => {
    if (c.get('member').kind !== 'human') httpError(403, 'HUMAN_ONLY', '镜像设置只能由人类管理员修改');
  };
  const liveProject = (c: Context<AppEnv>) => {
    const p = getProject(c.get('deps').db, c.req.param('id') ?? '');
    if (!p || p.deletedAt) httpError(404, 'NOT_FOUND');
    return p;
  };
  app.get('/api/v1/projects/:id/mirror', requireAuth, (c) => {
    const { db } = c.get('deps');
    const me = c.get('member');
    const p = liveProject(c);
    if (!me.isAdmin && projectRoleOf(db, me.id, p.id) === null) httpError(403, 'FORBIDDEN');
    return c.json({ mirror: getMirrorConfig(db, p.id), status: mirrorStatus(db, p.id) });
  });
  app.put('/api/v1/projects/:id/mirror', requireAuth, requirePerm('admin.projects'), async (c) => {
    humanOnly(c);
    const { db, now } = c.get('deps');
    const p = liveProject(c);
    const body = MirrorBody.parse(await c.req.json());
    const mirror = enableMirror(db, p.id, { mode: body.mode, url: body.url ?? null, branch: body.branch ?? 'main' }, actorOf(c.get('member')), now());
    return c.json({ mirror, status: mirrorStatus(db, p.id) });
  });
  app.post('/api/v1/projects/:id/mirror/resync', requireAuth, requirePerm('admin.projects'), (c) => {
    humanOnly(c);
    const { db, now } = c.get('deps');
    const p = liveProject(c);
    resyncMirror(db, p.id, actorOf(c.get('member')), now());
    return c.json({ ok: true, status: mirrorStatus(db, p.id) });
  });

  app.get('/api/v1/types', requireAuth, (c) => c.json({ types: listTypes(c.get('deps').db) }));
  app.post('/api/v1/types', ...adminCatalog, async (c) => c.json({ type: createType(c.get('deps').db, TypeBody.parse(await c.req.json())) }));
  app.patch('/api/v1/types/:id', ...adminCatalog, async (c) =>
    c.json({ type: updateType(c.get('deps').db, c.req.param('id'), TypeBody.partial().parse(await c.req.json())) }),
  );
  app.delete('/api/v1/types/:id', ...adminCatalog, (c) => {
    const t = getType(c.get('deps').db, c.req.param('id'));
    if (t?.name === '团队标准' && c.get('member').kind !== 'human') httpError(403, 'HUMAN_ONLY', '删除团队标准类型只能由人类执行');
    deleteType(c.get('deps').db, c.req.param('id'), c.req.query('migrateTo'));
    return c.json({ ok: true });
  });

  app.get('/api/v1/languages', requireAuth, (c) => c.json({ languages: listLanguages(c.get('deps').db) }));
  app.post('/api/v1/languages', ...adminCatalog, async (c) =>
    c.json({ language: createLanguage(c.get('deps').db, LangBody.parse(await c.req.json()).name) }),
  );
  app.patch('/api/v1/languages/:id', ...adminCatalog, async (c) =>
    c.json({ language: renameLanguage(c.get('deps').db, c.req.param('id'), LangBody.parse(await c.req.json()).name) }),
  );
  app.delete('/api/v1/languages/:id', ...adminCatalog, (c) => {
    deleteLanguage(c.get('deps').db, c.req.param('id'), c.req.query('migrateTo'));
    return c.json({ ok: true });
  });
}
