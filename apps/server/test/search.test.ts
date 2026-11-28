import { afterEach, expect, test } from 'bun:test';
import { publicProjectId } from '../src/catalog/projects';
import { getMember } from '../src/members/repo';
import { insertMemory, setStatus, updateMemory } from '../src/memories/store';
import { exportRecallIndex } from '../src/search/recall-index';
import { qualityBonus } from '../src/search/ranking';
import { search } from '../src/search/search';
import { api, newMemory, startTestServer, type TestServer } from './helpers';

let s: TestServer;
afterEach(() => s?.stop());

async function setup() {
  s = await startTestServer();
  const admin = api(s, await s.login('admin', '7410'));
  const p = (await admin.post('/projects', { code: 'p', name: 'p' })).body.project;
  const other = (await admin.post('/projects', { code: 'o', name: 'o' })).body.project;
  const me = getMember(s.db, (await admin.get('/me')).body.member.id)!;
  const actor = { kind: 'human' as const, memberId: me.id };
  const add = (projectId: string, title: string, summary = '摘要', extra = {}) =>
    insertMemory(s.db, newMemory(s, projectId, { title, summary, ...extra }), actor, new Date());
  return { admin, p, other, me, actor, add };
}

test('两字查询"超时"命中含"超时"的记忆（短查询退回 LIKE）', async () => {
  const { p, me, add } = await setup();
  add(p.id, '接口超时重试要加抖动');
  add(p.id, '刘海屏适配');
  const hits = search(s.db, { member: me, projectId: p.id, text: '超时' });
  expect(hits.map((h) => h.entry.title)).toEqual(['接口超时重试要加抖动']);
  expect(hits[0]!.reason).toContain('超时');
});

test('按报错特征或文件路径检索也能命中（只出现在触发条件里）', async () => {
  const { p, me, add } = await setup();
  add(p.id, '构建缓存导致运行旧代码', '构建前先清缓存', { triggers: { files: ['src/build/cache.ts'], errorSignatures: ['E_STALE_CACHE: build cache out of date'], keywords: [] } });
  add(p.id, '刘海屏适配');
  expect(search(s.db, { member: me, projectId: p.id, text: 'E_STALE_CACHE' }).map((h) => h.entry.title)).toEqual(['构建缓存导致运行旧代码']);
  expect(search(s.db, { member: me, projectId: p.id, text: 'src/build/cache.ts' }).map((h) => h.entry.title)).toEqual(['构建缓存导致运行旧代码']);
});

test('三字以上走全文检索，只返回摘要级条目', async () => {
  const { p, me, add } = await setup();
  add(p.id, '横屏切换后安全区未刷新', '监听 canvas-resize 后调用 updateArea');
  const hits = search(s.db, { member: me, projectId: p.id, text: '安全区' });
  expect(hits).toHaveLength(1);
  expect((hits[0]!.entry as any).body).toBeUndefined();
});

test('pending 不出现；其他项目不出现；公共知识库出现', async () => {
  const { p, other, me, add } = await setup();
  add(p.id, '安全区 已生效');
  add(p.id, '安全区 待审', '摘要', { status: 'pending' });
  add(other.id, '安全区 别的项目');
  add(publicProjectId(s.db), '安全区 公共');
  const titles = search(s.db, { member: me, projectId: p.id, text: '安全区' }).map((h) => h.entry.title).sort();
  expect(titles).toEqual(['安全区 公共', '安全区 已生效']);
});

test('同等相关度下被点赞的排名更高', async () => {
  const { p, me, add } = await setup();
  const a = add(p.id, '资源加载失败缓存');
  const b = add(p.id, '资源加载失败缓存');
  s.db.run("insert into likes(memory_id, member_id, active, history) values (?, 'u1', 1, '[]'), (?, 'u2', 1, '[]')", [b.id, b.id]);
  const hits = search(s.db, { member: me, projectId: p.id, text: '资源加载' });
  expect(hits[0]!.entry.id).toBe(b.id);
  expect(hits[0]!.entry.likes).toBe(2);
  expect(hits[1]!.entry.id).toBe(a.id);
});

test('收藏的排更高并标记 favorite；Agent 继承负责人的收藏', async () => {
  const { admin, p, me, add } = await setup();
  const a = add(p.id, '资源加载失败缓存');
  const b = add(p.id, '资源加载失败缓存');
  s.db.run('insert into favorites(member_id, memory_id, created_at) values (?, ?, ?)', [me.id, a.id, new Date().toISOString()]);
  const hits = search(s.db, { member: me, projectId: p.id, text: '资源加载' });
  expect(hits[0]!.entry.id).toBe(a.id);
  expect(hits[0]!.favorite).toBe(true);
  expect(hits[1]!.favorite).toBe(false);
  const bot = (await admin.post('/members', { name: 'bot', kind: 'agent', ownerId: me.id, isAdmin: true })).body.member;
  const botHits = search(s.db, { member: getMember(s.db, bot.id)!, projectId: p.id, text: '资源加载' });
  expect(botHits.find((h) => h.entry.id === a.id)!.favorite).toBe(true);
  expect(b.id).toBeDefined();
});

test('qualityBonus 有上限 0.5、下限 0', () => {
  expect(qualityBonus({ likes: 1e6, useful: 1e6, wrong: 0, avoided: 1e6 })).toBe(0.5);
  expect(qualityBonus({ likes: 0, useful: 0, wrong: 9, avoided: 0 })).toBe(0);
  expect(qualityBonus({ likes: 0, useful: 0, wrong: 0, avoided: 0 })).toBe(0);
});

test('GET /search 需要读权限并返回命中', async () => {
  const { admin, p, add } = await setup();
  add(p.id, '安全区 已生效');
  const r = await admin.get(`/search?project=${p.id}&q=${encodeURIComponent('安全区')}`);
  expect(r.status).toBe(200);
  expect(r.body.hits).toHaveLength(1);
  await admin.post('/members', { name: 'X', kind: 'human', password: 'pass-x' });
  expect((await api(s, await s.login('X', 'pass-x')).get(`/search?project=${p.id}&q=abc`)).status).toBe(403);
});

test('GET /search 的 types / languages 接受名称或 id；未知名称不放宽过滤', async () => {
  const { admin, p, add } = await setup();
  const typeId = (name: string) => (s.db.query('select id from memory_types where name = ?').get(name) as any).id;
  const langId = (name: string) => (s.db.query('select id from languages where name = ?').get(name) as any).id;
  const k = add(p.id, '安全区 项目知识', '摘要', { languageIds: [langId('TypeScript')] });
  const std = add(p.id, '安全区 团队标准', '摘要', { typeId: typeId('团队标准') });
  const q = (extra: string) => admin.get(`/search?project=${p.id}&q=${encodeURIComponent('安全区')}${extra}`).then((r) => r.body.hits.map((h: any) => h.entry.id).sort());
  expect(await q('')).toEqual([k.id, std.id].sort());
  expect(await q(`&types=${encodeURIComponent('团队标准')}`)).toEqual([std.id]);
  expect(await q(`&types=${typeId('项目知识')}`)).toEqual([k.id]);
  expect(await q('&languages=typescript')).toEqual([k.id]);
  expect(await q(`&types=${encodeURIComponent('不存在的类型')}`)).toEqual([]);
});

test('特殊字符查询不报错', async () => {
  const { p, me, add } = await setup();
  add(p.id, 'quote "test" AND OR NOT *');
  expect(() => search(s.db, { member: me, projectId: p.id, text: '"test" AND (' })).not.toThrow();
});

test('导出召回索引：增量 cursor 与 removed', async () => {
  const { p, actor, add } = await setup();
  const a = add(p.id, '一');
  const b = add(p.id, '二');
  const first = exportRecallIndex(s.db, [p.id], 0);
  expect(first.upserts.map((e) => e.id).sort()).toEqual([a.id, b.id].sort());
  expect(first.removed).toEqual([]);
  updateMemory(s.db, a.id, { summary: '新摘要' }, 1, actor);
  const second = exportRecallIndex(s.db, [p.id], first.cursor);
  expect(second.upserts.map((e) => e.id)).toEqual([a.id]);
  expect(second.upserts[0]!.summary).toBe('新摘要');
  setStatus(s.db, b.id, 'recycled', actor);
  const third = exportRecallIndex(s.db, [p.id], second.cursor);
  expect(third.upserts).toEqual([]);
  expect(third.removed).toEqual([b.id]);
  expect(exportRecallIndex(s.db, [p.id], third.cursor).upserts).toEqual([]);
});

test('质量加成计入健康分：高分略升、低分略降，总范围仍在 [0, 0.5]', async () => {
  const { qualityBonus } = await import('../src/search/ranking');
  const base = { likes: 2, useful: 1, wrong: 0, avoided: 1 };
  expect(qualityBonus({ ...base, health: 100 })).toBeGreaterThan(qualityBonus(base));
  expect(qualityBonus({ ...base, health: 10 })).toBeLessThan(qualityBonus(base));
  expect(qualityBonus({ likes: 1000, useful: 1000, wrong: 0, avoided: 1000, health: 100 })).toBe(0.5);
  expect(qualityBonus({ likes: 0, useful: 0, wrong: 0, avoided: 0, health: 0 })).toBe(0);
});
