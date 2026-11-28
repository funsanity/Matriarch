import type { Id, Member, Permission, RoleName } from './types';

const VISITOR: Permission[] = ['memory.read'];
const MEMBER: Permission[] = [...VISITOR, 'memory.create', 'memory.like', 'memory.favorite', 'memory.feedback'];
const MAINTAINER: Permission[] = [
  ...MEMBER, 'memory.edit', 'memory.delete', 'memory.approve', 'event.resolve', 'readlog.viewProject',
];
const ALL: Permission[] = [
  ...MAINTAINER, 'admin.members', 'admin.projects', 'admin.catalog', 'admin.models', 'admin.settings',
  'ai.unpause', 'recycle.purge',
];

export const ROLE_PERMISSIONS: Record<RoleName, Permission[]> = {
  visitor: VISITOR,
  member: MEMBER,
  maintainer: MAINTAINER,
  admin: ALL,
};

/** 仅人类可用的权限：Agent 即使角色允许也拒绝。 */
export const HUMAN_ONLY: Permission[] = ['memory.like', 'ai.unpause', 'recycle.purge'];

export function can(member: Member, perm: Permission, projectRole: RoleName | null): boolean {
  if (member.disabled) return false;
  if (member.kind === 'agent' && HUMAN_ONLY.includes(perm)) return false;
  if (member.isAdmin) return true;
  if (!projectRole) return false;
  return ROLE_PERMISSIONS[projectRole].includes(perm);
}

/** 责任方：人类是自己，Agent 归属其负责人。 */
export function partyOf(m: Member): Id {
  return m.kind === 'human' ? m.id : (m.ownerId ?? m.id);
}
