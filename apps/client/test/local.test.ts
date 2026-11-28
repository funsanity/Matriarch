import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { undo } from '../../server/src/audit/undo';
import { promoteToStandard } from '../../server/src/memories/ops';
import { insertMemory } from '../../server/src/memories/store';
import { newMemory, type TestServer } from '../../server/test/helpers';
import { Api } from '../src/api/client';
import { homePath } from '../src/config/home';
import { cachedMemory, cacheMemory } from '../src/local/cache';
import { enqueue, flushQueue, queuedCount } from '../src/local/queue';
import { RecallIndex } from '../src/local/recall-index';
import { searchOffline } from '../src/local/sync';
import { loadInbox, syncOnce } from '../src/local/sync';
import { serverWithAgent, tempHome } from './local-helpers';

const t = tempHome('local');
let s: TestServer | null = null;
beforeEach(() => t.setup());
afterEach(() => {
  s?.stop();
  s = null;
  t.teardown();
});
const sys = { kind: 'system-ai', role: 'reviewer' } as const;

test('服务端不可达时 enqueue 落盘；恢复后 flushQueue 上传并清空', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const entry = { sessionKey: 's1', tool: 'claude-code', at: new Date().toISOString(), kind: 'search', query: '刘海', memoryIds: [] };
  enqueue('reads', { projectId: ctx.projectId, entries: [entry] });
  enqueue('reads', { projectId: ctx.projectId, entries: [entry] });
  expect(queuedCount()).toBe(2);
  const down = new Api({ server: 'http://127.0.0.1:9', token: ctx.binding.profile.token }, { timeoutMs: 300 });
  expect(await flushQueue(down)).toEqual({ sent: 0, dropped: 0, remaining: 2 });
  expect(queuedCount()).toBe(2);
  const up = new Api(ctx.binding.profile);
  expect(await flushQueue(up)).toEqual({ sent: 2, dropped: 0, remaining: 0 });
  expect(queuedCount()).toBe(0);
  expect((ctx.s.db.query('select count(*) n from read_logs').get() as any).n).toBe(2);
});

test('服务端拒绝（4xx）的条目被移出队列，不会卡住后面的条目', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  enqueue('event', { type: 'evidence-invalid', memoryId: 'no-such', payload: {} });
  enqueue('reads', { projectId: ctx.projectId, entries: [] });
  expect(await flushQueue(new Api(ctx.binding.profile))).toEqual({ sent: 1, dropped: 1, remaining: 0 });
});

test('syncOnce 拉取索引；收到 deleted 通知后本地缓存删除且索引移除', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const m = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { authorId: ctx.agentId }), sys);
  const first = await syncOnce(ctx.binding);
  expect(first.changed).toBe(1);
  expect(first.notifications).toBe(1);
  expect(RecallIndex.load('game').entries().map((e) => e.id)).toEqual([m.id]);
  expect(RecallIndex.load('game').budget.perInjectMax).toBe(3);
  cacheMemory('game', m);
  expect(cachedMemory('game', m.id)?.title).toBe(m.title);
  await ctx.admin.post(`/memories/${m.id}/delete`);
  const second = await syncOnce(ctx.binding);
  expect(second.notifications).toBe(1);
  expect(cachedMemory('game', m.id)).toBeNull();
  expect(RecallIndex.load('game').entries()).toEqual([]);
  expect((await syncOnce(ctx.binding)).changed).toBe(0);
});

test('同步收到 promoted → 来源条目缓存清理、从召回索引移除，新标准加入', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const a = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { authorId: ctx.agentId }), sys);
  const b = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { authorId: ctx.agentId, title: 'SafeArea 顶栏适配' }), sys);
  await syncOnce(ctx.binding);
  expect(RecallIndex.load('game').entries().map((e) => e.id).sort()).toEqual([a.id, b.id].sort());
  cacheMemory('game', a);
  cacheMemory('game', b);
  const adminId = (await ctx.admin.get('/me')).body.member.id;
  const { memory: std } = promoteToStandard(ctx.s.db, { kind: 'human', memberId: adminId }, [a.id, b.id], {
    title: '刘海屏顶栏统一用 SafeArea', summary: '团队标准', body: a.body, triggers: a.triggers,
  });
  await syncOnce(ctx.binding);
  const promoted = loadInbox().filter((n) => n.kind === 'promoted');
  expect(promoted.map((n) => n.payload.fromId).sort()).toEqual([a.id, b.id].sort());
  expect(promoted.every((n) => n.payload.memoryId === std.id)).toBe(true);
  const ids = RecallIndex.load('game').entries().map((e) => e.id);
  expect(ids).toEqual([std.id]);
  expect(cachedMemory('game', a.id)).toBeNull();
  expect(cachedMemory('game', b.id)).toBeNull();
});

test('通知里的失效条目若本次增量里仍生效（例如已撤销），不从索引移除', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const a = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { authorId: ctx.agentId }), sys);
  const b = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { authorId: ctx.agentId, title: 'SafeArea 顶栏适配' }), sys);
  await syncOnce(ctx.binding);
  const human = { kind: 'human', memberId: (await ctx.admin.get('/me')).body.member.id } as const;
  const { auditId } = promoteToStandard(ctx.s.db, human, [a.id, b.id], { title: '标准', summary: 's', body: a.body, triggers: a.triggers });
  undo(ctx.s.db, auditId, human);
  await syncOnce(ctx.binding);
  expect(RecallIndex.load('game').entries().map((e) => e.id).sort()).toEqual([a.id, b.id].sort());
});

test('searchOffline 返回结果且 reason 以"离线"开头；1–2 字中文也能命中', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId), sys);
  await syncOnce(ctx.binding);
  const hits = searchOffline('game', '刘海');
  expect(hits).toHaveLength(1);
  expect(hits[0]!.reason.startsWith('离线')).toBe(true);
  expect(searchOffline('game', '顶栏 SafeArea')[0]!.entry.title).toBe('刘海屏下顶栏按钮被遮挡');
  expect(searchOffline('game', '完全无关')).toEqual([]);
  expect(searchOffline('nope', '刘海')).toEqual([]);
});

test('索引文件损坏时重建为空而不抛错', () => {
  mkdirSync(homePath('cache', 'game'), { recursive: true });
  writeFileSync(homePath('cache', 'game', 'recall.json'), '{broken');
  const idx = RecallIndex.load('game');
  expect(idx.entries()).toEqual([]);
  expect(idx.cursor).toBe('');
  writeFileSync(homePath('cache', 'game', 'recall.json'), JSON.stringify({ entries: 'not-an-array' }));
  expect(RecallIndex.load('game').entries()).toEqual([]);
});

test('损坏的队列文件不阻塞上传', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  enqueue('reads', { projectId: ctx.projectId, entries: [] });
  writeFileSync(homePath('queue', '0000-broken.json'), 'xx');
  const r = await flushQueue(new Api(ctx.binding.profile));
  expect(r.sent).toBe(1);
  expect(readdirSync(homePath('queue')).filter((f) => f.endsWith('.json'))).toEqual([]);
});
