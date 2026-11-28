import { afterEach, expect, test } from 'bun:test';
import type { CheckRule } from '@matriarch/shared/types';
import { insertMemory } from '../src/memories/store';
import { toRecallEntry } from '../src/search/ranking';
import { api, newMemory, startTestServer, type TestServer } from './helpers';

const RULE: CheckRule = { kind: 'regex', pattern: '\\.toFixed\\(2\\)', files: ['src/**/*.ts'], message: '金额不要用 toFixed(2)' };

let s: TestServer | null = null;
afterEach(() => {
  s?.stop();
  s = null;
});

async function setup() {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const projectId = (await admin.post('/projects', { code: 'game', name: '游戏' })).body.project.id;
  const mk = async (name: string) => (await admin.post('/members', { name, kind: 'human', password: `pass-${name}` })).body.member.id as string;
  const authorId = await mk('Author');
  const maintId = await mk('Maint');
  const reporterId = await mk('Rep');
  await admin.put(`/projects/${projectId}/roles`, { roles: [{ memberId: authorId, role: 'member' }, { memberId: maintId, role: 'maintainer' }, { memberId: reporterId, role: 'member' }] });
  const m = insertMemory(s.db, { ...newMemory(s, projectId, { title: '金额用整数分', authorId }), status: 'active', checkRule: RULE }, { kind: 'system-ai', role: 'reviewer' });
  const agentOf = async (id: string) => (await admin.get('/members')).body.members.find((x: any) => x.ownerId === id).id as string;
  const rep = api(s, await s.agentToken(await agentOf(reporterId)));
  return { admin, projectId, m, authorId, maintId, reporterId, rep };
}

const report = (client: ReturnType<typeof api>, memoryId: string, file = 'src/pay.ts', line = 3) =>
  client.post('/events', { type: 'pit-recurred', memoryId, payload: { file, line, excerpt: 'return amount.toFixed(2);' } });

test('召回条目带检查规则', async () => {
  const c = await setup();
  expect(toRecallEntry(s!.db, c.m, 0).checkRule).toEqual(RULE);
});

test('上报坑复发 → 记录命中、pit-recurred 事件、触发复审（原因"坑复发：文件:行"）、通知作者与维护者', async () => {
  const c = await setup();
  const r = await report(c.rep, c.m.id);
  expect(r.status).toBe(200);
  expect(r.body.status).toBe('recorded');
  const hit = s!.db.query('select * from rule_hits where memory_id = ?').get(c.m.id) as any;
  expect(hit).toMatchObject({ file: 'src/pay.ts', line: 3, false_positive: 0 });
  const ev = s!.db.query("select * from events where type = 'pit-recurred' and memory_id = ?").get(c.m.id) as any;
  expect(JSON.parse(ev.payload)).toMatchObject({ file: 'src/pay.ts', line: 3 });
  const run = s!.db.query("select * from review_runs where kind = 'trigger' and memory_id = ?").get(c.m.id) as any;
  expect(JSON.parse(run.scope).reason).toBe('坑复发：src/pay.ts:3');
  const notified = (s!.db.query("select member_id from notifications where kind = 'pit-recurred'").all() as any[]).map((x) => x.member_id);
  expect(notified).toContain(c.authorId);
  expect(notified).toContain(c.maintId);
});

test('同一记忆 + 文件 24 小时内去重：不重复记事件、不重复触发', async () => {
  const c = await setup();
  await report(c.rep, c.m.id, 'src/pay.ts', 3);
  // 让第一次复审结束，确认第二次不会再排队
  s!.db.run("update review_runs set status = 'done'");
  const again = await report(c.rep, c.m.id, 'src/pay.ts', 9);
  expect(again.body.status).toBe('duplicate');
  expect((s!.db.query("select count(*) n from events where type = 'pit-recurred'").get() as any).n).toBe(1);
  expect((s!.db.query("select count(*) n from review_runs where kind = 'trigger'").get() as any).n).toBe(1);
  // 另一个文件不受影响
  expect((await report(c.rep, c.m.id, 'src/other.ts', 1)).body.status).toBe('recorded');
  // 24 小时后再报 → 重新记录
  s!.advance(25 * 3600_000);
  expect((await report(c.rep, c.m.id, 'src/pay.ts', 3)).body.status).toBe('recorded');
});

test('没有检查规则的记忆、payload 缺文件 → 不记录', async () => {
  const c = await setup();
  const plain = insertMemory(s!.db, { ...newMemory(s!, c.projectId, { title: '无规则' }), status: 'active' }, { kind: 'system-ai', role: 'reviewer' });
  expect((await report(c.rep, plain.id)).body.status).toBe('no-rule');
  expect((await c.rep.post('/events', { type: 'pit-recurred', memoryId: c.m.id, payload: {} })).status).toBe(422);
  expect((s!.db.query('select count(*) n from rule_hits').get() as any).n).toBe(0);
});
