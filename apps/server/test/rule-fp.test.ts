import { afterEach, expect, test } from 'bun:test';
import type { CheckRule } from '@matriarch/shared/types';
import { computeHealth } from '../src/curator/health';
import { CURATOR, reviewMemories } from '../src/curator/review';
import { createRun } from '../src/curator/runs';
import { selectScheduled } from '../src/curator/scheduler';
import { newId } from '../src/db';
import { updateContent } from '../src/memories/ops';
import { getMemory, insertMemory } from '../src/memories/store';
import { ruleStats } from '../src/rules/hits';
import { getSettings, patchSettings } from '../src/settings/store';
import { assess, installCurator } from './curator-helpers';
import { api, newMemory, startTestServer, type TestServer } from './helpers';

const RULE: CheckRule = { kind: 'regex', pattern: '\\.toFixed\\(2\\)', files: ['src/**/*.ts'], message: '金额不要用 toFixed(2)' };
const DAY = 86400_000;

let s: TestServer | null = null;
afterEach(() => {
  s?.stop();
  s = null;
});

async function setup() {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const projectId = (await admin.post('/projects', { code: 'game', name: '游戏' })).body.project.id;
  const repId = (await admin.post('/members', { name: 'Rep', kind: 'human', password: 'pass-rep' })).body.member.id as string;
  const visId = (await admin.post('/members', { name: 'Vis', kind: 'human', password: 'pass-vis' })).body.member.id as string;
  await admin.put(`/projects/${projectId}/roles`, { roles: [{ memberId: repId, role: 'member' }, { memberId: visId, role: 'visitor' }] });
  const m = insertMemory(s.db, { ...newMemory(s, projectId, { title: '金额用整数分' }), status: 'active', checkRule: RULE }, { kind: 'system-ai', role: 'reviewer' });
  const agentId = (await admin.get('/members')).body.members.find((x: any) => x.ownerId === repId).id as string;
  const rep = api(s, await s.agentToken(agentId));
  const vis = api(s, await s.login('Vis', 'pass-vis'));
  const human = api(s, await s.login('Rep', 'pass-rep'));
  return { admin, projectId, m, rep, vis, human, agentId };
}

const report = (client: ReturnType<typeof api>, memoryId: string, file = 'src/pay.ts', line = 3, excerpt = 'return amount.toFixed(2);') =>
  client.post('/events', { type: 'pit-recurred', memoryId, payload: { file, line, excerpt } });

/** 直接写命中记录（不同成员，便于凑误报统计）。 */
function seedHits(memoryId: string, total: number, fps: number, at = new Date()) {
  for (let i = 0; i < total; i++) {
    s!.db.run('insert into rule_hits(id, memory_id, member_id, file, line, excerpt, false_positive, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)', [
      newId(), memoryId, `member-${i}`, `src/f${i}.ts`, 1, 'x', i < fps ? 1 : 0, at.toISOString(),
    ]);
  }
}

test('标误报：人类成员标记即确认；之后同一位置（同摘录）不再记录；列表可见；访客与不存在的命中被拒', async () => {
  const c = await setup();
  const hitId = (await report(c.rep, c.m.id)).body.hitId as string;
  const list = (await c.rep.get(`/memories/${c.m.id}/rule-hits`)).body.hits;
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ id: hitId, file: 'src/pay.ts', line: 3, falsePositive: false });
  expect((await c.vis.post(`/memories/${c.m.id}/rule-hits/${hitId}/false-positive`)).status).toBe(403);
  expect((await c.human.post(`/memories/${c.m.id}/rule-hits/nope/false-positive`)).status).toBe(404);
  const r = await c.human.post(`/memories/${c.m.id}/rule-hits/${hitId}/false-positive`);
  expect(r.status).toBe(200);
  expect(r.body.confirmed).toBe(true);
  expect(r.body.hit.falsePositive).toBe(true);
  expect(r.body.stats).toMatchObject({ hits: 1, falsePositives: 1 });
  s!.advance(25 * 3600_000);
  expect((await report(c.rep, c.m.id, 'src/pay.ts', 3)).body.status).toBe('false-positive');
  expect((await report(c.rep, c.m.id, 'src/pay.ts', 7)).body.status).toBe('false-positive');
  expect((await report(c.rep, c.m.id, 'src/pay.ts', 7, 'other.toFixed(2)')).body.status).toBe('recorded');
  // 项目级列表（本地网页用）
  const all = (await c.rep.get(`/rule-hits?project=${c.projectId}`)).body.hits;
  expect(all.map((h: any) => h.memoryTitle)).toContain('金额用整数分');
});

test('误报按 文件 + 摘录（规范化空白）匹配：同一行号写出新的坑照常记录；摘录相同仅空白不同视为同一处', async () => {
  const c = await setup();
  const hitId = (await report(c.rep, c.m.id, 'src/pay.ts', 42, 'const label = price.toFixed(2); // 展示用')).body.hitId as string;
  await c.human.post(`/memories/${c.m.id}/rule-hits/${hitId}/false-positive`);
  // 同一行号，后来写出了真正的坑
  const real = await report(c.rep, c.m.id, 'src/pay.ts', 42, 'return amount.toFixed(2);');
  expect(real.body.status).toBe('recorded');
  const rows = s!.db.query('select * from rule_hits where memory_id = ? and file = ? and line = 42 order by created_at').all(c.m.id, 'src/pay.ts') as any[];
  expect(rows.map((x) => [x.excerpt, x.false_positive])).toEqual([['const label = price.toFixed(2); // 展示用', 1], ['return amount.toFixed(2);', 0]]);
  // 原误报位置挪了行、空白有变化 → 仍是同一处
  expect((await report(c.rep, c.m.id, 'src/pay.ts', 50, 'const  label = price.toFixed(2);   // 展示用')).body.status).toBe('false-positive');
  // 其他文件同样的摘录不算
  expect((await report(c.rep, c.m.id, 'src/other.ts', 42, 'const label = price.toFixed(2); // 展示用')).body.status).toBe('recorded');
});

test('Agent 标误报只是"待人确认"的建议：不计入误报统计、不抑制上报；人类在同位置再标一次即确认', async () => {
  const c = await setup();
  const now = new Date();
  const db = s!.db;
  const m = () => getMemory(db, c.m.id)!;
  const evidence = () => computeHealth(db, m(), getSettings(db).health, new Date()).parts.evidence;
  db.run('update memories set updated_at = ?, reviewed_at = ?, health = 90 where id = ?', [new Date(now.getTime() - 9 * DAY).toISOString(), new Date(now.getTime() - 8 * DAY).toISOString(), c.m.id]);
  // Agent 连标 3 处
  const ids: string[] = [];
  for (const f of ['src/a.ts', 'src/b.ts', 'src/c.ts']) ids.push((await report(c.rep, c.m.id, f, 1, `${f}.toFixed(2)`)).body.hitId);
  for (const id of ids) {
    const r = await c.rep.post(`/memories/${c.m.id}/rule-hits/${id}/false-positive`);
    expect(r.status).toBe(200);
    expect(r.body.confirmed).toBe(false);
    expect(r.body.hit).toMatchObject({ falsePositive: false, falsePositiveSuggested: true });
  }
  expect(ruleStats(db, m())).toMatchObject({ hits: 3, falsePositives: 0 });
  expect(evidence()).toBe(100);
  expect(selectScheduled(db, getSettings(db), now)).not.toContain(c.m.id);
  // 同一位置照常上报（服务端不抑制）
  expect((await report(c.rep, c.m.id, 'src/a.ts', 1, 'src/a.ts.toFixed(2)')).body.status).not.toBe('false-positive');
  // 列表里标出"Agent 认为误报，待确认"
  const listed = (await c.human.get(`/rule-hits?project=${c.projectId}`)).body.hits as any[];
  expect(listed.find((h) => h.id === ids[0])).toMatchObject({ falsePositive: false, falsePositiveSuggested: true });
  // 确认误报导出接口只给人类确认过的
  expect((await c.rep.get(`/rule-false-positives?project=${c.projectId}`)).body.items).toEqual([]);
  // 人类确认
  const ok = await c.human.post(`/memories/${c.m.id}/rule-hits/${ids[0]}/false-positive`);
  expect(ok.body.confirmed).toBe(true);
  expect(ok.body.hit).toMatchObject({ falsePositive: true });
  expect(ruleStats(db, m())).toMatchObject({ falsePositives: 1 });
  expect((await report(c.rep, c.m.id, 'src/a.ts', 1, 'src/a.ts.toFixed(2)')).body.status).toBe('false-positive');
  const items = (await c.rep.get(`/rule-false-positives?project=${c.projectId}`)).body.items;
  expect(items).toEqual([{ memoryId: c.m.id, file: 'src/a.ts', line: 1, excerpt: 'src/a.ts.toFixed(2)' }]);
  expect((await c.vis.get(`/rule-false-positives?project=${c.projectId}`)).status).toBe(200);
  expect((await c.rep.get('/rule-false-positives?project=nope')).status).toBe(422);
});

test('误报 ≥ fpMin 且误报率 > fpRate → 证据项扣 30、进入定时复审候选；不够数或率不够不扣；规则改了统计重新算', async () => {
  const c = await setup();
  const now = new Date();
  const db = s!.db;
  // 不是"有变化 / 低分 / 长期未用 / 有反馈"的记忆：更新于 9 天前，8 天前复审过
  db.run('update memories set updated_at = ?, reviewed_at = ?, health = 90 where id = ?', [new Date(now.getTime() - 9 * DAY).toISOString(), new Date(now.getTime() - 8 * DAY).toISOString(), c.m.id]);
  const m = () => getMemory(db, c.m.id)!;
  const evidence = () => computeHealth(db, m(), getSettings(db).health, now).parts.evidence;
  seedHits(c.m.id, 4, 2, now);
  expect(ruleStats(db, m())).toMatchObject({ hits: 4, falsePositives: 2 });
  expect(evidence()).toBe(100);
  expect(selectScheduled(db, getSettings(db), now)).not.toContain(c.m.id);
  db.run("update rule_hits set false_positive = 1 where member_id = 'member-2'");
  expect(evidence()).toBe(70);
  expect(selectScheduled(db, getSettings(db), now)).toContain(c.m.id);
  // 率不够（3 / 6 = 0.5，不大于 0.5）
  db.run('insert into rule_hits(id, memory_id, member_id, file, line, excerpt, created_at) values (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)', [
    newId(), c.m.id, 'x1', 'a.ts', 1, '', now.toISOString(), newId(), c.m.id, 'x2', 'a.ts', 1, '', now.toISOString(),
  ]);
  expect(evidence()).toBe(100);
  db.run("update rule_hits set false_positive = 1 where member_id = 'x1'");
  expect(evidence()).toBe(70);
  // 阈值可设置
  patchSettings(db, { rules: { fpMin: 10 } });
  expect(evidence()).toBe(100);
  patchSettings(db, { rules: { fpMin: 3 } });
  // 规则改写后只统计新规则生效后的命中
  updateContent(db, CURATOR, c.m.id, { checkRule: { ...RULE, pattern: 'toFixed\\(2\\);$' } }, m().version, 'update', new Date(now.getTime() + 1000));
  expect(ruleStats(db, m()).hits).toBe(0);
  expect(computeHealth(db, m(), getSettings(db).health, now).parts.evidence).toBe(100);
});

test('整理提示带规则与误报统计；整理 AI 可去掉规则、改写规则；不合格的改写被丢弃', async () => {
  const c = await setup();
  const db = s!.db;
  patchSettings(db, { executionMode: 'direct' });
  seedHits(c.m.id, 4, 3);
  let content: unknown = { checkRule: { ...RULE, pattern: '(a+)+$' } };
  const cur = installCurator(s!, (ids) => ({ assessments: assess(ids), suggestions: [{ kind: 'update', ids: [c.m.id], reason: '规则误报多', content }] }));
  const run = () => reviewMemories(s!.deps, [c.m.id], createRun(db, 'manual', { reason: 'test' }, null, 1, new Date()));
  // 不合格的规则改写：整条建议被丢弃（只改规则、规则又不合格 → 没有可执行的内容）
  const bad = await run();
  expect(bad.dropped).toBe(1);
  expect(getMemory(db, c.m.id)!.checkRule).toEqual(RULE);
  const user = cur.requests[0]!.user;
  expect(user).toContain('checkRule');
  expect(user).toContain('toFixed');
  expect(user).toMatch(/"falsePositives": 3/);
  expect(cur.requests[0]!.system).toContain('checkRule');
  expect(JSON.stringify(cur.requests[0]!.schema)).toContain('checkRule');
  // 改写规则
  content = { checkRule: { ...RULE, pattern: 'amount\\.toFixed\\(2\\)', flags: '' } };
  await run();
  expect(getMemory(db, c.m.id)!.checkRule).toEqual({ ...RULE, pattern: 'amount\\.toFixed\\(2\\)' });
  // 去掉规则：记忆本身保留
  content = { checkRule: null };
  await run();
  const after = getMemory(db, c.m.id)!;
  expect(after.checkRule).toBeNull();
  expect(after.status).toBe('active');
});

test('人类在后台改规则：不合格 → 422；null 去掉规则', async () => {
  const c = await setup();
  const v = getMemory(s!.db, c.m.id)!.version;
  const bad = await c.admin.patch(`/memories/${c.m.id}`, { baseVersion: v, patch: { checkRule: { ...RULE, files: ['**/*'] } } });
  expect(bad.status).toBe(422);
  const ok = await c.admin.patch(`/memories/${c.m.id}`, { baseVersion: v, patch: { checkRule: null } });
  expect(ok.status).toBe(200);
  expect(getMemory(s!.db, c.m.id)!.checkRule).toBeNull();
});
