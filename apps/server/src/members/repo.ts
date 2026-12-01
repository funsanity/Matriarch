import type { Database } from 'bun:sqlite';
import type { Id, Member, RoleName } from '@matriarch/shared/types';
import { json } from '../db/index';

export function memberFromRow(r: any): Member {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    ownerId: r.owner_id ?? null,
    isAdmin: r.is_admin === 1,
    disabled: r.disabled === 1,
    gitEmails: json.parse<string[]>(r.git_emails, []),
    isDefaultAgent: r.is_default_agent === 1,
    usingDefaultPassword: r.using_default_password === 1,
    searchTierCap: r.search_tier_cap ?? null,
    searchTier: r.search_tier ?? null,
  };
}

export function getMember(db: Database, id: Id): Member | null {
  const r = db.query('select * from members where id = ?').get(id);
  return r ? memberFromRow(r) : null;
}

export function getMemberByName(db: Database, name: string): Member | null {
  const r = db.query('select * from members where name = ?').get(name);
  return r ? memberFromRow(r) : null;
}

/** 成员在项目内的角色；公共知识库无显式角色时视为 member；已删除项目无角色。 */
export function projectRoleOf(db: Database, memberId: Id, projectId: Id): RoleName | null {
  const p = db.query('select builtin, deleted_at from projects where id = ?').get(projectId) as any;
  if (!p || p.deleted_at) return null;
  const r = db.query('select role from project_roles where project_id = ? and member_id = ?').get(projectId, memberId) as any;
  if (r) return r.role as RoleName;
  return p.builtin === 1 ? 'member' : null;
}
