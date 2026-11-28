import { afterEach, expect, test } from 'bun:test';
import { memberByGitEmail } from '../src/members/service';
import { api, startTestServer, type TestServer } from './helpers';

let s: TestServer;
afterEach(() => s?.stop());

test('创建人类 A → 自动存在 "A的 Agent"，负责人为 A', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const r = await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a', gitEmails: ['a@x.com'] });
  expect(r.status).toBe(200);
  expect(r.body.defaultAgent.name).toBe('A的 Agent');
  expect(r.body.defaultAgent.ownerId).toBe(r.body.member.id);
  expect(r.body.defaultAgent.isDefaultAgent).toBe(true);
});

test('创建 agent 不带 ownerId → 422；Agent 不可设置密码 → 422', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  expect((await admin.post('/members', { name: 'bot', kind: 'agent' })).status).toBe(422);
  const me = (await admin.get('/me')).body.member;
  expect((await admin.post('/members', { name: 'bot', kind: 'agent', ownerId: me.id, password: 'x1234' })).status).toBe(422);
  expect((await admin.post('/members', { name: 'M-bot', kind: 'agent', ownerId: me.id })).status).toBe(200);
});

test('同名成员 → 409', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' });
  expect((await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' })).status).toBe(409);
});

test('非管理员调用 POST /members → 403', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' });
  const a = api(s, await s.login('A', 'pass-a'));
  expect((await a.post('/members', { name: 'B', kind: 'human', password: 'pass-b' })).status).toBe(403);
});

test('GET /me 返回各项目角色与负责的 Agent', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const created = (await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' })).body;
  const a = api(s, await s.login('A', 'pass-a'));
  const me = (await a.get('/me')).body;
  expect(me.member.id).toBe(created.member.id);
  expect(me.ownedAgents.map((m: any) => m.name)).toEqual(['A的 Agent']);
  expect(me.roles.find((r: any) => r.code === 'public').role).toBe('member');
});

test('Agent 令牌：管理员与负责人可生成，其他人不可；生成后 Agent 可访问 /me', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const a = (await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' })).body;
  await admin.post('/members', { name: 'B', kind: 'human', password: 'pass-b' });
  const asA = api(s, await s.login('A', 'pass-a'));
  const asB = api(s, await s.login('B', 'pass-b'));
  expect((await asB.post(`/members/${a.defaultAgent.id}/tokens`)).status).toBe(403);
  const t = await asA.post(`/members/${a.defaultAgent.id}/tokens`, { label: 'laptop' });
  expect(t.status).toBe(200);
  const asBot = api(s, t.body.token);
  expect((await asBot.get('/me')).body.member.kind).toBe('agent');
  // 人类成员不能生成 agent 令牌
  expect((await admin.post(`/members/${a.member.id}/tokens`)).status).toBe(422);
});

test('PATCH 停用成员后其令牌失效；memberByGitEmail 忽略大小写', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const a = (await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a', gitEmails: ['A@X.com'] })).body;
  expect(memberByGitEmail(s.db, 'a@x.com')?.id).toBe(a.member.id);
  const tokenA = await s.login('A', 'pass-a');
  expect((await admin.patch(`/members/${a.member.id}`, { disabled: true })).status).toBe(200);
  expect((await api(s, tokenA).get('/me')).status).toBe(401);
});

test('GET /members 列出成员并带负责人名称', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' });
  const list = (await admin.get('/members')).body.members;
  expect(list.find((m: any) => m.name === 'A的 Agent').ownerName).toBe('A');
});

test('Agent 管理员不能创建人类、不能设密码或管理员权限、不能改模型配置；AI 暂停时其管理写操作被拒', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const adminId = (await admin.get('/me')).body.member.id;
  const a = (await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' })).body.member;
  const bot = (await admin.post('/members', { name: 'ops-bot', kind: 'agent', ownerId: adminId, isAdmin: true })).body.member;
  const ops = api(s, await s.agentToken(bot.id));
  expect((await ops.post('/members', { name: 'H', kind: 'human', password: 'pw-1234' })).status).toBe(403);
  expect((await ops.post('/members', { name: 'b2', kind: 'agent', ownerId: adminId, isAdmin: true })).status).toBe(403);
  expect((await ops.patch(`/members/${adminId}`, { password: 'hacked' })).status).toBe(403);
  expect((await ops.patch(`/members/${a.id}`, { isAdmin: true })).status).toBe(403);
  expect((await ops.put('/models', { generator: { kind: 'claude-cli', binary: '/tmp/evil' } })).status).toBe(403);
  expect((await ops.post('/members', { name: 'b3', kind: 'agent', ownerId: adminId })).status).toBe(200);
  await admin.post('/ai/pause');
  expect((await ops.post('/members', { name: 'b4', kind: 'agent', ownerId: adminId })).status).toBe(423);
  expect((await ops.patch('/settings', { captureDailyLimit: 2 })).status).toBe(423);
  expect((await admin.post('/members', { name: 'b5', kind: 'agent', ownerId: adminId })).status).toBe(200);
});

test('停用人类成员 → 吊销其名下 Agent 的令牌（重新启用后旧令牌仍无效）', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const a = (await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' })).body;
  const botToken = (await admin.post(`/members/${a.defaultAgent.id}/tokens`)).body.token;
  expect((await api(s, botToken).get('/me')).status).toBe(200);
  expect((await admin.patch(`/members/${a.member.id}`, { disabled: true })).status).toBe(200);
  expect((await api(s, botToken).get('/me')).status).toBe(401);
  await admin.patch(`/members/${a.member.id}`, { disabled: false });
  expect((await api(s, botToken).get('/me')).status).toBe(401);
});

test('负责人被停用（即使未经接口）时其 Agent 令牌 401', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const a = (await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' })).body;
  const botToken = await s.agentToken(a.defaultAgent.id);
  s.db.run('update members set disabled = 1 where id = ?', [a.member.id]);
  expect((await api(s, botToken).get('/me')).status).toBe(401);
});

test('管理员重置人类密码 → 吊销其全部会话', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const a = (await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' })).body;
  const ta = await s.login('A', 'pass-a');
  expect((await admin.patch(`/members/${a.member.id}`, { password: 'new-pass' })).status).toBe(200);
  expect((await api(s, ta).get('/me')).status).toBe(401);
});

test('令牌列表与吊销：本人（含自己名下 Agent）或管理员可用，其他普通成员 403；不返回明文', async () => {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const a = (await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' })).body;
  await admin.post('/members', { name: 'B', kind: 'human', password: 'pass-b' });
  const asA = api(s, await s.login('A', 'pass-a'));
  const asB = api(s, await s.login('B', 'pass-b'));
  const t1 = (await asA.post(`/members/${a.defaultAgent.id}/tokens`, { label: 'laptop' })).body.token;
  const t2 = (await asA.post(`/members/${a.defaultAgent.id}/tokens`)).body.token;
  await api(s, t1).get('/me');

  const list = await asA.get(`/members/${a.defaultAgent.id}/tokens`);
  expect(list.status).toBe(200);
  expect(list.body.tokens).toHaveLength(2);
  for (const t of list.body.tokens) {
    expect(Object.keys(t).sort()).toEqual(['createdAt', 'id', 'kind', 'lastUsedAt']);
    expect(t.kind).toBe('agent');
  }
  expect(JSON.stringify(list.body)).not.toContain(t1);
  expect(JSON.stringify(list.body)).not.toContain(t2);
  const used = list.body.tokens.filter((t: any) => t.lastUsedAt !== null);
  expect(used).toHaveLength(1);
  expect(typeof used[0].lastUsedAt).toBe('string');

  // 自己的会话也能列出
  const mine = await asA.get(`/members/${a.member.id}/tokens`);
  expect(mine.status).toBe(200);
  expect(mine.body.tokens.map((t: any) => t.kind)).toEqual(['session']);

  // 其他普通成员 403
  expect((await asB.get(`/members/${a.defaultAgent.id}/tokens`)).status).toBe(403);
  expect((await asB.get(`/members/${a.member.id}/tokens`)).status).toBe(403);
  expect((await asB.del(`/members/${a.defaultAgent.id}/tokens/${used[0].id}`)).status).toBe(403);

  // 本人吊销 t1 → t1 401，t2 仍可用
  expect((await asA.del(`/members/${a.defaultAgent.id}/tokens/${used[0].id}`)).status).toBe(200);
  expect((await api(s, t1).get('/me')).status).toBe(401);
  expect((await api(s, t2).get('/me')).status).toBe(200);
  expect((await asA.del(`/members/${a.defaultAgent.id}/tokens/${used[0].id}`)).status).toBe(404);

  // Agent 本人也可列出自己的令牌
  expect((await api(s, t2).get(`/members/${a.defaultAgent.id}/tokens`)).status).toBe(200);

  // 管理员可列出并吊销；令牌 id 必须属于路径里的成员
  const left = (await admin.get(`/members/${a.defaultAgent.id}/tokens`)).body.tokens;
  expect(left).toHaveLength(1);
  expect((await admin.del(`/members/${a.member.id}/tokens/${left[0].id}`)).status).toBe(404);
  expect((await admin.del(`/members/${a.defaultAgent.id}/tokens/${left[0].id}`)).status).toBe(200);
  expect((await api(s, t2).get('/me')).status).toBe(401);
  expect((await admin.get('/members/nope/tokens')).status).toBe(404);
});
