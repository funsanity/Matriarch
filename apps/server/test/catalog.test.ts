import { afterEach, expect, test } from 'bun:test';
import { api, rawMemory, startTestServer, type TestServer } from './helpers';

let s: TestServer;
afterEach(() => s?.stop());

async function setup() {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  return admin;
}

test('新建两个项目并分配角色；人类的默认 Agent 自动获得同样角色', async () => {
  const admin = await setup();
  const p1 = (await admin.post('/projects', { code: 'puzzle', name: 'puzzle_game' })).body.project;
  const p2 = (await admin.post('/projects', { code: 'shop', name: 'shop_server' })).body.project;
  expect(p1.code).toBe('puzzle');
  expect(p2.id).not.toBe(p1.id);
  const a = (await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' })).body;
  expect((await admin.put(`/projects/${p1.id}/roles`, { roles: [{ memberId: a.member.id, role: 'maintainer' }] })).status).toBe(200);
  const roles = (await admin.get(`/projects/${p1.id}/roles`)).body.roles;
  expect(roles.find((r: any) => r.memberId === a.member.id).role).toBe('maintainer');
  expect(roles.find((r: any) => r.memberId === a.defaultAgent.id).role).toBe('maintainer');
});

test('显式给默认 Agent 指定的角色优先于自动跟随', async () => {
  const admin = await setup();
  const p = (await admin.post('/projects', { code: 'p', name: 'p' })).body.project;
  const a = (await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' })).body;
  await admin.put(`/projects/${p.id}/roles`, {
    roles: [{ memberId: a.member.id, role: 'maintainer' }, { memberId: a.defaultAgent.id, role: 'member' }],
  });
  const roles = (await admin.get(`/projects/${p.id}/roles`)).body.roles;
  expect(roles.find((r: any) => r.memberId === a.defaultAgent.id).role).toBe('member');
});

test('项目代码重复 → 409；非管理员不能建项目', async () => {
  const admin = await setup();
  await admin.post('/projects', { code: 'p', name: 'p' });
  expect((await admin.post('/projects', { code: 'p', name: 'x' })).status).toBe(409);
  await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' });
  expect((await api(s, await s.login('A', 'pass-a')).post('/projects', { code: 'q', name: 'q' })).status).toBe(403);
});

test('删除项目后其记忆进回收站，恢复后回到原状态；公共知识库不可删', async () => {
  const admin = await setup();
  const p = (await admin.post('/projects', { code: 'p', name: 'p' })).body.project;
  const m1 = rawMemory(s.db, { projectId: p.id, status: 'active' });
  const m2 = rawMemory(s.db, { projectId: p.id, status: 'pending' });
  expect((await admin.del(`/projects/${p.id}`)).status).toBe(200);
  const st = (id: string) => (s.db.query('select status from memories where id = ?').get(id) as any).status;
  expect(st(m1)).toBe('recycled');
  expect(st(m2)).toBe('recycled');
  expect((await admin.get('/projects')).body.projects.some((x: any) => x.id === p.id)).toBe(false);
  expect((await admin.post(`/projects/${p.id}/restore`)).status).toBe(200);
  expect(st(m1)).toBe('active');
  expect(st(m2)).toBe('pending');
  const pub = (await admin.get('/projects')).body.projects.find((x: any) => x.code === 'public');
  expect((await admin.del(`/projects/${pub.id}`)).status).toBe(422);
});

test('删除 30 天后不能恢复', async () => {
  const admin = await setup();
  const p = (await admin.post('/projects', { code: 'p', name: 'p' })).body.project;
  await admin.del(`/projects/${p.id}`);
  s.advance(31 * 24 * 3600 * 1000);
  const again = api(s, await s.login('admin', '7410')); // 会话令牌 30 天过期，重新登录
  expect((await again.post(`/projects/${p.id}/restore`)).status).toBe(422);
});

test('删除使用中的类型：不带迁移目标 422，带目标则迁移', async () => {
  const admin = await setup();
  const p = (await admin.post('/projects', { code: 'p', name: 'p' })).body.project;
  const t = (await admin.post('/types', { name: '架构决策', approval: 'approver' })).body.type;
  expect(t.threshold).toBe(85);
  const target = (await admin.get('/types')).body.types.find((x: any) => x.name === '项目知识');
  const m = rawMemory(s.db, { projectId: p.id, typeId: t.id });
  const r = await admin.del(`/types/${t.id}`);
  expect(r.status).toBe(422);
  expect(r.body.code).toBe('MIGRATION_TARGET_REQUIRED');
  expect((await admin.del(`/types/${t.id}?migrateTo=${target.id}`)).status).toBe(200);
  expect((s.db.query('select type_id from memories where id = ?').get(m) as any).type_id).toBe(target.id);
});

test('个人记忆类型不可删除；修改类型门槛为 90 生效', async () => {
  const admin = await setup();
  const types = (await admin.get('/types')).body.types;
  const personal = types.find((x: any) => x.name === '个人记忆');
  expect((await admin.del(`/types/${personal.id}`)).status).toBe(422);
  const pk = types.find((x: any) => x.name === '项目知识');
  expect((await admin.patch(`/types/${pk.id}`, { threshold: 90 })).body.type.threshold).toBe(90);
  expect((await admin.patch(`/types/${pk.id}`, { threshold: 101 })).status).toBe(422);
});

test('语言增删改，删除使用中的语言需要迁移目标', async () => {
  const admin = await setup();
  const p = (await admin.post('/projects', { code: 'p', name: 'p' })).body.project;
  const go = (await admin.post('/languages', { name: 'Go' })).body.language;
  const ts = (await admin.get('/languages')).body.languages.find((x: any) => x.name === 'TypeScript');
  const m = rawMemory(s.db, { projectId: p.id, languageIds: [go.id] });
  expect((await admin.del(`/languages/${go.id}`)).status).toBe(422);
  expect((await admin.del(`/languages/${go.id}?migrateTo=${ts.id}`)).status).toBe(200);
  expect(JSON.parse((s.db.query('select language_ids from memories where id = ?').get(m) as any).language_ids)).toEqual([ts.id]);
  expect((await admin.patch(`/languages/${ts.id}`, { name: 'TS' })).body.language.name).toBe('TS');
});

test('内置类型不能改名（团队标准的保护按名称识别）；Agent 管理员不能删除团队标准类型', async () => {
  const admin = await setup();
  const types = (await admin.get('/types')).body.types;
  const std = types.find((x: any) => x.name === '团队标准');
  const r = await admin.patch(`/types/${std.id}`, { name: '普通经验' });
  expect(r.status).toBe(422);
  expect((await admin.get('/types')).body.types.some((x: any) => x.name === '团队标准')).toBe(true);
  expect((await admin.patch(`/types/${std.id}`, { threshold: 90 })).status).toBe(200);
  const adminId = (await admin.get('/me')).body.member.id;
  const bot = (await admin.post('/members', { name: 'ops', kind: 'agent', ownerId: adminId, isAdmin: true })).body.member;
  const ops = api(s, await s.agentToken(bot.id));
  const pk = types.find((x: any) => x.name === '项目知识');
  expect((await ops.del(`/types/${std.id}?migrateTo=${pk.id}`)).status).toBe(403);
});
