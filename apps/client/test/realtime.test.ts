import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createApp } from '../../server/src/app';
import { deliver } from '../../server/src/notify/deliver';
import { patchSettings } from '../../server/src/settings/store';
import { createRealtime, withRealtime } from '../../server/src/ws';
import type { TestServer } from '../../server/test/helpers';
import { backoffDelay, connectRealtime, createSyncController, startBackgroundSync, type RealtimeConnection, type RealtimeHint } from '../src/local/realtime';
import { loadInbox, syncOnce } from '../src/local/sync';
import { serverWithAgent, tempHome } from './local-helpers';

const t = tempHome('realtime');
let s: TestServer | null = null;
const cleanups: (() => void)[] = [];
beforeEach(() => t.setup());
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  s?.stop();
  s = null;
  t.teardown();
});

const waitFor = async (cond: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await Bun.sleep(5);
  return cond();
};

test('指数退避：1s、2s、4s … 封顶 60s', () => {
  expect([0, 1, 2, 3, 4, 5, 6, 7, 20].map((n) => backoffDelay(n))).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  expect(backoffDelay(3, 10, 50)).toBe(50);
});

/** 可控的假连接：测试手动切换连接状态、发提示。 */
function fakeConnect() {
  const state = { connects: 0, closed: 0, onHint: (_: RealtimeHint) => {}, onState: (_: boolean) => {}, conn: null as (RealtimeConnection & { up: boolean }) | null };
  const connect = (onHint: (h: RealtimeHint) => void, onState: (c: boolean) => void) => {
    state.connects++;
    state.onHint = onHint;
    state.onState = onState;
    const conn = { up: false, get connected() { return this.up; }, close: () => { state.closed++; } };
    state.conn = conn;
    return conn;
  };
  return { state, connect };
}

test('同步控制器：提示合并为一次拉取，通知按 id 去重；轮询模式不连接', async () => {
  let calls = 0;
  let release: () => void = () => {};
  const results = [
    { ids: ['n1'], realtime: 'websocket' as const },
    { ids: ['n1', 'n2'], realtime: 'websocket' as const },
    { ids: ['n2'], realtime: 'websocket' as const },
  ];
  const got: string[] = [];
  const f = fakeConnect();
  const ctl = createSyncController({
    sync: async () => {
      const r = results[Math.min(calls, results.length - 1)]!;
      calls++;
      if (calls === 2) await new Promise<void>((res) => (release = res));
      return r;
    },
    connect: f.connect,
    pollSeconds: () => 30,
    onNotifications: (ids) => got.push(...ids),
  });
  cleanups.push(() => ctl.stop());
  await ctl.trigger();
  expect(f.state.connects).toBe(1); // 服务端设置为 websocket → 建立连接
  f.state.conn!.up = true;
  f.state.onState(true); // 连上后立即补拉一次（第 2 次，挂起）
  f.state.onHint({ type: 'notification' });
  f.state.onHint({ type: 'notification' });
  f.state.onHint({ type: 'sync' });
  await Bun.sleep(10);
  expect(calls).toBe(2);
  release();
  await waitFor(() => calls === 3, 200);
  await Bun.sleep(20);
  expect(calls).toBe(3); // 挂起期间的 3 个提示只多拉一次
  expect(got).toEqual(['n1', 'n2']); // 重复的 n1、n2 不再上报

  // 服务端改回轮询 → 断开连接
  results.push({ ids: [], realtime: 'poll' as any });
  results.splice(0, results.length - 1);
  await ctl.trigger();
  expect(f.state.closed).toBe(1);
  expect(ctl.mode).toBe('poll');
});

test('同步控制器：连接断开回到 pollSeconds 轮询，连上后放宽为兜底间隔', async () => {
  const f = fakeConnect();
  const ctl = createSyncController({ sync: async () => ({ ids: [], realtime: 'websocket' }), connect: f.connect, pollSeconds: () => 30, safetyMs: 300_000 });
  cleanups.push(() => ctl.stop());
  await ctl.trigger();
  expect(ctl.nextDelayMs()).toBe(30_000);
  f.state.conn!.up = true;
  f.state.onState(true);
  expect(ctl.nextDelayMs()).toBe(300_000);
  f.state.conn!.up = false;
  f.state.onState(false);
  expect(ctl.nextDelayMs()).toBe(30_000);
});

/** 在指定端口（0 = 随机）上为测试服务端开放 WebSocket。 */
function serveRealtime(srv: TestServer, port = 0) {
  const app = createApp(srv.deps);
  const rt = createRealtime(srv.deps);
  return Bun.serve({ port, fetch: withRealtime(rt, app.fetch), websocket: rt.websocket });
}

test('connectRealtime：令牌无效时不连接并按退避重试；通知投递后 100 毫秒内收到提示', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  patchSettings(ctx.s.db, { realtime: 'websocket' });
  const ws = serveRealtime(ctx.s);
  cleanups.push(() => ws.stop(true));
  const server = `http://localhost:${ws.port}`;

  let badAttempts = 0;
  const bad = connectRealtime({ server, token: 'invalid' }, () => {}, { minBackoffMs: 20, maxBackoffMs: 40, onAttempt: () => badAttempts++ });
  cleanups.push(() => bad.close());
  await waitFor(() => badAttempts >= 3, 500);
  expect(badAttempts).toBeGreaterThanOrEqual(3);
  expect(bad.connected).toBe(false);

  const hints: string[] = [];
  const conn = connectRealtime({ server, token: ctx.binding.profile.token }, (h) => hints.push(h.type));
  cleanups.push(() => conn.close());
  expect(await waitFor(() => conn.connected, 1000)).toBe(true);
  const t0 = Date.now();
  deliver(ctx.s.db, ctx.agentId, 'memory-active', { memoryId: 'x' });
  expect(await waitFor(() => hints.length > 0, 100)).toBe(true);
  expect(Date.now() - t0).toBeLessThan(100);
  expect(hints).toEqual(['notification']);
});

test('后台同步：提示到达即同步、重复提示不重复收通知；服务端重启 → 回到轮询并退避重连，期间的通知不丢', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  patchSettings(ctx.s.db, { realtime: 'websocket' });
  let ws = serveRealtime(ctx.s);
  const port = ws.port;
  cleanups.push(() => ws.stop(true));
  const binding = { ...ctx.binding, profile: { ...ctx.binding.profile, server: `http://localhost:${port}` } };
  let syncs = 0;
  const bg = startBackgroundSync(binding, {
    sync: async () => (syncs++, syncOnce(binding, { timeoutMs: 1000 })),
    pollSeconds: () => 0.2,
    firstDelayMs: 0,
    minBackoffMs: 20,
    maxBackoffMs: 80,
  });
  cleanups.push(() => bg.stop());
  expect(await waitFor(() => bg.connected, 2000)).toBe(true);
  const before = syncs;

  const id = deliver(ctx.s.db, ctx.agentId, 'memory-active', { memoryId: 'x', title: 't' })!;
  expect(await waitFor(() => loadInbox().some((n) => n.id === id), 500)).toBe(true);
  expect(syncs).toBeGreaterThan(before);
  // 重复提示：再触发几次同步，消息中心里同一通知只有一条
  await bg.trigger();
  await bg.trigger();
  expect(loadInbox().filter((n) => n.id === id)).toHaveLength(1);

  // 服务端停止 → 连接断开、回到轮询
  ws.stop(true);
  expect(await waitFor(() => !bg.connected, 1000)).toBe(true);
  expect(bg.mode).toBe('websocket');
  expect(bg.nextDelayMs()).toBe(200);
  // 断开期间投递的通知：重启后由补拉 / 轮询拿到
  const missed = deliver(ctx.s.db, ctx.agentId, 'updated', { memoryId: 'y' })!;
  ws = serveRealtime(ctx.s, port);
  expect(await waitFor(() => bg.connected, 2000)).toBe(true);
  expect(await waitFor(() => loadInbox().some((n) => n.id === missed), 1000)).toBe(true);
  expect(loadInbox().filter((n) => n.id === id)).toHaveLength(1);
});
