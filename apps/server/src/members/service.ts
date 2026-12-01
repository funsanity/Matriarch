import type { Database } from 'bun:sqlite';
import type { Id, Member, MemberKind, RoleName, SearchTier } from '@matriarch/shared/types';
import { issueToken, revokeMemberTokens } from '../auth/tokens';
import { newId } from '../db/index';
import { httpError } from '../http/errors';
import { setTierCap } from '../search/tiers';
import { getMember, getMemberByName, memberFromRow, projectRoleOf } from './repo';

export { getMember, getMemberByName, memberFromRow, projectRoleOf };

export interface CreateMemberInput {
  name: string;
  kind: MemberKind;
  ownerId?: Id;
  isAdmin?: boolean;
  password?: string;
  gitEmails?: string[];
}

function insert(db: Database, m: Omit<Member, 'id' | 'disabled' | 'usingDefaultPassword' | 'searchTierCap' | 'searchTier'>, now: Date): Member {
  if (getMemberByName(db, m.name)) httpError(409, 'CONFLICT', `成员名已存在：${m.name}`);
  const id = newId();
  db.run(
    `insert into members(id, name, kind, owner_id, is_admin, git_emails, is_default_agent, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, m.name, m.kind, m.ownerId, m.isAdmin ? 1 : 0, JSON.stringify(m.gitEmails), m.isDefaultAgent ? 1 : 0, now.toISOString()],
  );
  return getMember(db, id)!;
}

/** 创建成员；人类同时创建默认 Agent "<姓名>的 Agent"。 */
export function createMember(db: Database, input: CreateMemberInput, now = new Date()): { member: Member; defaultAgent: Member | null } {
  if (input.kind === 'agent') {
    if (input.password) httpError(422, 'VALIDATION', 'Agent 成员不能设置密码');
    const owner = input.ownerId ? getMember(db, input.ownerId) : null;
    if (!owner || owner.kind !== 'human') httpError(422, 'VALIDATION', 'Agent 成员必须指定人类负责人');
  } else if (!input.password) {
    httpError(422, 'VALIDATION', '人类成员必须设置初始密码');
  }
  return db.transaction(() => {
    const member = insert(db, {
      name: input.name,
      kind: input.kind,
      ownerId: input.kind === 'agent' ? input.ownerId! : null,
      isAdmin: input.isAdmin ?? false,
      gitEmails: input.gitEmails ?? [],
      isDefaultAgent: false,
    }, now);
    let defaultAgent: Member | null = null;
    if (member.kind === 'human') {
      db.run('insert into credentials(member_id, password_hash) values (?, ?)', [member.id, Bun.password.hashSync(input.password!)]);
      defaultAgent = insert(db, {
        name: `${member.name}的 Agent`,
        kind: 'agent',
        ownerId: member.id,
        isAdmin: false,
        gitEmails: [],
        isDefaultAgent: true,
      }, now);
    }
    return { member, defaultAgent };
  })();
}

export interface UpdateMemberInput {
  name?: string;
  disabled?: boolean;
  isAdmin?: boolean;
  gitEmails?: string[];
  password?: string;
  searchTierCap?: SearchTier | null;
}

export function updateMember(db: Database, id: Id, patch: UpdateMemberInput): Member {
  const m = getMember(db, id);
  if (!m) httpError(404, 'NOT_FOUND');
  if (patch.name !== undefined && patch.name !== m.name) {
    if (getMemberByName(db, patch.name)) httpError(409, 'CONFLICT', `成员名已存在：${patch.name}`);
    db.run('update members set name = ? where id = ?', [patch.name, id]);
  }
  if (patch.disabled !== undefined) db.run('update members set disabled = ? where id = ?', [patch.disabled ? 1 : 0, id]);
  // 停用人类：吊销其会话与其名下 Agent 的全部令牌（重新启用后需重新签发）
  if (patch.disabled === true && m.kind === 'human') {
    revokeMemberTokens(db, id, ['session', 'handoff']);
    for (const a of ownedAgents(db, id)) revokeMemberTokens(db, a.id, ['agent']);
  }
  if (patch.isAdmin !== undefined) db.run('update members set is_admin = ? where id = ?', [patch.isAdmin ? 1 : 0, id]);
  if (patch.gitEmails !== undefined) db.run('update members set git_emails = ? where id = ?', [JSON.stringify(patch.gitEmails), id]);
  if (patch.searchTierCap !== undefined) setTierCap(db, id, patch.searchTierCap);
  if (patch.password !== undefined) {
    if (m.kind !== 'human') httpError(422, 'VALIDATION', 'Agent 成员不能设置密码');
    db.run('update credentials set password_hash = ? where member_id = ?', [Bun.password.hashSync(patch.password), id]);
    revokeMemberTokens(db, id, ['session', 'handoff']); // 管理员重置密码：旧会话全部失效
  }
  return getMember(db, id)!;
}

export function listMembers(db: Database): (Member & { ownerName: string | null })[] {
  const rows = db.query('select m.*, o.name as owner_name from members m left join members o on o.id = m.owner_id order by m.created_at').all() as any[];
  return rows.map((r) => ({ ...memberFromRow(r), ownerName: r.owner_name ?? null }));
}

export function ownedAgents(db: Database, ownerId: Id): Member[] {
  return (db.query("select * from members where owner_id = ? and kind = 'agent' order by created_at").all(ownerId) as any[]).map(memberFromRow);
}

export function memberByGitEmail(db: Database, email: string): Member | null {
  const target = email.trim().toLowerCase();
  const rows = db.query("select * from members where git_emails != '[]' and disabled = 0").all() as any[];
  const r = rows.find((row) => (JSON.parse(row.git_emails) as string[]).some((e) => e.toLowerCase() === target));
  return r ? memberFromRow(r) : null;
}

export function issueAgentToken(db: Database, agentId: Id, now = new Date(), label?: string): string {
  const agent = getMember(db, agentId);
  if (!agent) httpError(404, 'NOT_FOUND');
  if (agent.kind !== 'agent') httpError(422, 'VALIDATION', '只能为 Agent 成员生成令牌');
  return issueToken(db, agentId, 'agent', now, { label });
}

export interface ProjectRoleView { projectId: Id; code: string; name: string; role: RoleName | null }

/** 成员可见的项目与角色（管理员可见全部项目）。 */
export function rolesOf(db: Database, member: Member): ProjectRoleView[] {
  const projects = db.query('select id, code, name from projects where deleted_at is null order by builtin desc, created_at').all() as any[];
  return projects
    .map((p) => ({ projectId: p.id, code: p.code, name: p.name, role: projectRoleOf(db, member.id, p.id) }))
    .filter((p) => member.isAdmin || p.role !== null);
}
