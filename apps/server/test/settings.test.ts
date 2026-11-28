import { afterEach, expect, test } from 'bun:test';
import { assertAiAllowed, onAiResumed } from '../src/settings/ai-guard';
import { getSettings, patchSettings } from '../src/settings/store';
import { insertMemory } from '../src/memories/store';
import { api, newMemory, startTestServer, type TestServer } from './helpers';

let s: TestServer;
afterEach(() => s?.stop());

async function setup() {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const me = (await admin.get('/me')).body.member;
  const p = (await admin.post('/projects', { code: 'p', name: 'p' })).body.project;
  const bot = (await admin.post('/members', { name: 'M-bot', kind: 'agent', ownerId: me.id, isAdmin: true })).body.member;
  const botApi = api(s, await s.agentToken(bot.id));
  const m = insertMemory(s.db, newMemory(s, p.id, { title: '安全区刷新' }), { kind: 'human', memberId: me.id });
  return { admin, botApi, p, m, me };
}

test('默认设置值', async () => {
  s = await startTestServer();
  const st = getSettings(s.db);
  expect(st.executionMode).toBe('confirm');
  expect(st.recall).toEqual({ perInjectMax: 3, perSessionMax: 12, getMemoryPerSession: 8, bodyMaxChars: 4000 });
  expect(st.captureDailyLimit).toBe(20);
  expect(st.readLogRetentionDays).toBe(90);
  expect(st.pollSeconds).toBe(30);
  expect(st.aiPaused).toBe(false);
  expect(st.aiLimits).toEqual({ perRun: 50, perDay: 200 });
});

test('暂停后 agent 写操作 → 423，人类写操作成功，检索正常', async () => {
  const { admin, botApi, p, m } = await setup();
  expect((await botApi.post('/ai/pause')).status).toBe(200);
  const r = await botApi.patch(`/memories/${m.id}`, { baseVersion: 1, patch: { summary: 'agent 改' } });
  expect(r.status).toBe(423);
  expect(r.body.code).toBe('AI_PAUSED');
  expect((await botApi.post(`/memories/${m.id}/delete`)).status).toBe(423);
  expect((await botApi.post(`/memories/${m.id}/feedback`, { value: 'useful' })).status).toBe(423);
  expect((await botApi.post(`/memories/${m.id}/favorite`)).status).toBe(423);
  expect((await admin.patch(`/memories/${m.id}`, { baseVersion: 1, patch: { summary: '人改' } })).status).toBe(200);
  expect((await botApi.get(`/search?project=${p.id}&q=${encodeURIComponent('安全区')}`)).body.hits).toHaveLength(1);
  expect((await botApi.get(`/memories/${m.id}`)).status).toBe(200);
});

test('agent 调用 unpause → 403；人类解除后触发恢复回调', async () => {
  const { admin, botApi } = await setup();
  let resumed = 0;
  onAiResumed(s.db, () => { resumed += 1; });
  await admin.post('/ai/pause');
  const r = await botApi.post('/ai/unpause');
  expect(r.status).toBe(403);
  expect(r.body.code).toBe('HUMAN_ONLY');
  expect((await admin.post('/ai/unpause')).status).toBe(200);
  expect(getSettings(s.db).aiPaused).toBe(false);
  expect(resumed).toBe(1);
});

test('系统 AI 暂停时 423；每日上限超出时 423', async () => {
  s = await startTestServer();
  const now = new Date('2026-11-28T10:00:00Z');
  patchSettings(s.db, { aiLimits: { perRun: 50, perDay: 3 } });
  for (let i = 0; i < 3; i++) assertAiAllowed(s.db, { kind: 'system-ai', role: 'reviewer' }, 'review', now);
  expect(() => assertAiAllowed(s.db, { kind: 'system-ai', role: 'reviewer' }, 'review', now)).toThrow();
  // 第二天重置
  expect(() => assertAiAllowed(s.db, { kind: 'system-ai', role: 'reviewer' }, 'review', new Date('2026-11-29T10:00:00Z'))).not.toThrow();
  s.db.run("insert into settings(key, value) values ('aiPaused', 'true') on conflict(key) do update set value = 'true'");
  expect(() => assertAiAllowed(s.db, { kind: 'system-ai', role: 'generator' }, 'generate', new Date('2026-11-30T00:00:00Z'))).toThrow();
  // 人类不受暂停影响
  expect(() => assertAiAllowed(s.db, { kind: 'human', memberId: 'x' }, 'agent-write')).not.toThrow();
});

test('修改 pollSeconds 立即反映在 GET /settings；非法值 422；普通成员不能改', async () => {
  const { admin } = await setup();
  expect((await admin.patch('/settings', { pollSeconds: 10 })).status).toBe(200);
  expect((await admin.get('/settings')).body.settings.pollSeconds).toBe(10);
  expect((await admin.patch('/settings', { pollSeconds: 0 })).status).toBe(422);
  expect((await admin.patch('/settings', { aiPaused: true })).status).toBe(422);
  await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' });
  expect((await api(s, await s.login('A', 'pass-a')).patch('/settings', { pollSeconds: 5 })).status).toBe(403);
});

test('二期设置默认值与深合并的部分修改', async () => {
  const { admin, botApi } = await setup();
  const st = getSettings(s.db);
  expect(st.health.deleteBelow).toBe(30);
  expect(st.health.weights).toEqual({ review: 0.4, usage: 0.3, evidence: 0.15, freshness: 0.15 });
  expect(st.spotCheck.rates.delete).toBe(0.5);
  expect(st.spotCheck.pauseRate).toBe(0.3);
  expect(st.reviewSchedule).toEqual({ enabled: false, hour: 3, dailyQuota: 30, projectIds: [] });
  expect(st.brief).toEqual({ enabled: true, weekday: 1, hour: 9 });
  expect(st.aiRolePaused).toEqual({ reviewer: false, 'type-policy': false, curator: false });
  const r = await admin.patch('/settings', { health: { deleteBelow: 20 } });
  expect(r.status).toBe(200);
  expect(r.body.settings.health.deleteBelow).toBe(20);
  expect(r.body.settings.health.reviewBelow).toBe(60);
  expect(r.body.settings.health.weights.review).toBe(0.4);
  const r2 = await admin.patch('/settings', { recall: { perInjectMax: 5 } });
  expect(r2.body.settings.recall).toEqual({ perInjectMax: 5, perSessionMax: 12, getMemoryPerSession: 8, bodyMaxChars: 4000 });
  expect((await admin.patch('/settings', { aiRolePaused: { curator: true } })).status).toBe(422);
  expect((await admin.patch('/settings', { spotCheck: { rates: { delete: 1.5 } } })).status).toBe(422);
  void botApi;
});

test('M9 Agent 管理员不能改护栏设置（抽查、执行模式、AI 限额、健康分阈值）→ HUMAN_ONLY；其他设置可以；人类可以', async () => {
  const { admin, botApi } = await setup();
  for (const patch of [
    { spotCheck: { rates: { delete: 0 } } },
    { executionMode: 'direct' },
    { aiLimits: { perDay: 100000 } },
    { health: { deleteBelow: 90 } },
  ]) {
    const r = await botApi.patch('/settings', patch);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('HUMAN_ONLY');
  }
  expect(getSettings(s.db).spotCheck.rates.delete).toBe(0.5);
  expect(getSettings(s.db).executionMode).toBe('confirm');
  // 值未变化（与当前一致）不算修改
  expect((await botApi.patch('/settings', { executionMode: 'confirm', pollSeconds: 45 })).status).toBe(200);
  expect(getSettings(s.db).pollSeconds).toBe(45);
  expect((await admin.patch('/settings', { executionMode: 'direct', spotCheck: { rates: { delete: 0.2 } } })).status).toBe(200);
  expect(getSettings(s.db).executionMode).toBe('direct');
});
