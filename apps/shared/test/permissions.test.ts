import { expect, test } from 'bun:test';
import type { Member } from '../src/types';
import { can, partyOf } from '../src/permissions';

const base: Member = {
  id: 'h1', name: 'A', kind: 'human', ownerId: null, isAdmin: false, disabled: false,
  gitEmails: [], isDefaultAgent: false, usingDefaultPassword: false,
};
const human = base;
const agent: Member = { ...base, id: 'g1', kind: 'agent', ownerId: 'h1' };
const admin: Member = { ...base, id: 'adm', isAdmin: true };
const adminAgent: Member = { ...base, id: 'adm-g', kind: 'agent', ownerId: 'adm', isAdmin: true };

test('visitor 只读', () => {
  expect(can(human, 'memory.create', 'visitor')).toBe(false);
  expect(can(human, 'memory.read', 'visitor')).toBe(true);
});

test('member 可以创建、点赞、收藏、反馈，但不能批准', () => {
  for (const p of ['memory.create', 'memory.like', 'memory.favorite', 'memory.feedback'] as const) {
    expect(can(human, p, 'member')).toBe(true);
  }
  expect(can(human, 'memory.approve', 'member')).toBe(false);
});

test('maintainer 可以批准、处理事件、查看项目读取记录', () => {
  for (const p of ['memory.approve', 'event.resolve', 'readlog.viewProject', 'memory.delete'] as const) {
    expect(can(human, p, 'maintainer')).toBe(true);
  }
  expect(can(human, 'admin.members', 'maintainer')).toBe(false);
});

test('agent 不能点赞，即使是 maintainer', () => {
  expect(can(agent, 'memory.like', 'maintainer')).toBe(false);
});

test('admin 全部权限且不需要项目角色', () => {
  expect(can(admin, 'recycle.purge', null)).toBe(true);
  expect(can(admin, 'memory.approve', null)).toBe(true);
});

test('admin 为 agent 时仍不能 ai.unpause 和 recycle.purge', () => {
  expect(can(adminAgent, 'ai.unpause', null)).toBe(false);
  expect(can(adminAgent, 'recycle.purge', null)).toBe(false);
  expect(can(adminAgent, 'admin.settings', null)).toBe(true);
});

test('partyOf: agent 归属负责人', () => {
  expect(partyOf(agent)).toBe(human.id);
  expect(partyOf(human)).toBe(human.id);
});

test('无项目角色的非管理员无任何项目权限', () => {
  expect(can(human, 'memory.read', null)).toBe(false);
});

test('停用成员没有任何权限', () => {
  expect(can({ ...admin, disabled: true }, 'memory.read', null)).toBe(false);
});
