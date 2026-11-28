import type { Database } from 'bun:sqlite';
import type { Id, RoleName } from '@matriarch/shared/types';
import { newId, nextSeq } from '../db/index';
import { httpError } from '../http/errors';

export const PROJECT_RESTORE_DAYS = 30;

export interface Project {
  id: Id;
  code: string;
  name: string;
  repoUrl: string | null;
  mainBranch: string;
  builtin: boolean;
  createdAt: string;
  deletedAt: string | null;
}

export function projectFromRow(r: any): Project {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    repoUrl: r.repo_url ?? null,
    mainBranch: r.main_branch,
    builtin: r.builtin === 1,
    createdAt: r.created_at,
    deletedAt: r.deleted_at ?? null,
  };
}

export function getProject(db: Database, id: Id): Project | null {
  const r = db.query('select * from projects where id = ?').get(id);
  return r ? projectFromRow(r) : null;
}

export function getProjectByCode(db: Database, code: string): Project | null {
  const r = db.query('select * from projects where code = ?').get(code);
  return r ? projectFromRow(r) : null;
}

export function publicProjectId(db: Database): Id {
  return (db.query("select id from projects where code = 'public'").get() as any).id;
}

export function listProjects(db: Database, opts: { deleted?: boolean } = {}): Project[] {
  const where = opts.deleted ? 'deleted_at is not null' : 'deleted_at is null';
  return (db.query(`select * from projects where ${where} order by builtin desc, created_at`).all() as any[]).map(projectFromRow);
}

export function createProject(db: Database, input: { code: string; name: string; repoUrl?: string; mainBranch?: string }, now: Date): Project {
  if (getProjectByCode(db, input.code)) httpError(409, 'CONFLICT', `项目代码已存在：${input.code}`);
  const id = newId();
  db.run('insert into projects(id, code, name, repo_url, main_branch, created_at) values (?, ?, ?, ?, ?, ?)', [
    id, input.code, input.name, input.repoUrl ?? null, input.mainBranch ?? 'main', now.toISOString(),
  ]);
  return getProject(db, id)!;
}

export function updateProject(db: Database, id: Id, patch: { name?: string; repoUrl?: string | null; mainBranch?: string }): Project {
  const p = getProject(db, id);
  if (!p || p.deletedAt) httpError(404, 'NOT_FOUND');
  if (patch.name !== undefined) db.run('update projects set name = ? where id = ?', [patch.name, id]);
  if (patch.repoUrl !== undefined) db.run('update projects set repo_url = ? where id = ?', [patch.repoUrl, id]);
  if (patch.mainBranch !== undefined) db.run('update projects set main_branch = ? where id = ?', [patch.mainBranch, id]);
  return getProject(db, id)!;
}

/** 删除项目：项目与其记忆进入回收站，30 天内可恢复。 */
export function deleteProject(db: Database, id: Id, now: Date): void {
  const p = getProject(db, id);
  if (!p || p.deletedAt) httpError(404, 'NOT_FOUND');
  if (p.builtin) httpError(422, 'VALIDATION', '公共知识库不可删除');
  const at = now.toISOString();
  db.transaction(() => {
    db.run('update projects set deleted_at = ? where id = ?', [at, id]);
    const rows = db.query("select id from memories where project_id = ? and status != 'recycled'").all(id) as any[];
    for (const r of rows) {
      db.run(
        "update memories set status_before_delete = status, status = 'recycled', deleted_at = ?, change_seq = ? where id = ?",
        [at, nextSeq(db, 'memories'), r.id],
      );
    }
  })();
}

export function restoreProject(db: Database, id: Id, now: Date): Project {
  const p = getProject(db, id);
  if (!p || !p.deletedAt) httpError(404, 'NOT_FOUND');
  if (now.getTime() - Date.parse(p.deletedAt) > PROJECT_RESTORE_DAYS * 24 * 3600 * 1000) {
    httpError(422, 'EXPIRED', `已超过 ${PROJECT_RESTORE_DAYS} 天，不能恢复`);
  }
  db.transaction(() => {
    const rows = db.query('select id from memories where project_id = ? and deleted_at = ?').all(id, p.deletedAt) as any[];
    for (const r of rows) {
      db.run(
        'update memories set status = status_before_delete, status_before_delete = null, deleted_at = null, change_seq = ? where id = ?',
        [nextSeq(db, 'memories'), r.id],
      );
    }
    db.run('update projects set deleted_at = null where id = ?', [id]);
  })();
  return getProject(db, id)!;
}

export interface RoleAssignment { memberId: Id; role: Exclude<RoleName, 'admin'> }

/** 整体替换项目角色。人类成员的默认 Agent 未显式指定时跟随其角色。 */
export function setProjectRoles(db: Database, projectId: Id, roles: RoleAssignment[]): RoleAssignment[] {
  const p = getProject(db, projectId);
  if (!p || p.deletedAt) httpError(404, 'NOT_FOUND');
  const explicit = new Map(roles.map((r) => [r.memberId, r.role]));
  const all = new Map(explicit);
  for (const r of roles) {
    const agent = db.query("select id from members where owner_id = ? and is_default_agent = 1").get(r.memberId) as any;
    if (agent && !explicit.has(agent.id)) all.set(agent.id, r.role);
  }
  db.transaction(() => {
    db.run('delete from project_roles where project_id = ?', [projectId]);
    for (const [memberId, role] of all) {
      if (!db.query('select 1 from members where id = ?').get(memberId)) httpError(422, 'VALIDATION', `成员不存在：${memberId}`);
      db.run('insert into project_roles(project_id, member_id, role) values (?, ?, ?)', [projectId, memberId, role]);
    }
  })();
  return getProjectRoles(db, projectId);
}

export function getProjectRoles(db: Database, projectId: Id): (RoleAssignment & { name: string; kind: string })[] {
  return (db.query(
    'select pr.member_id, pr.role, m.name, m.kind from project_roles pr join members m on m.id = pr.member_id where pr.project_id = ? order by m.created_at',
  ).all(projectId) as any[]).map((r) => ({ memberId: r.member_id, role: r.role, name: r.name, kind: r.kind }));
}
