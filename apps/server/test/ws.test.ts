import { afterEach, expect, test } from 'bun:test';
import { revokeToken } from '../src/auth/tokens';
import { insertMemory } from '../src/memories/store';
import { deliver } from '../src/notify/deliver';
import { patchSettings } from '../src/settings/store';
import { WS_PATH } from '../src/ws';
import { api, newMemory, startTestServer, type TestServer } from './helpers';

let s: TestServer | null = null;
const sockets: WebSocket[] = [];
afterEach(() => {
  for (const w of sockets.splice(0)) w.close();
  s?.stop();
  s = null;
});
const sys = { kind: 'system-ai', role: 'reviewer' } as const;

interface Probe {
  ws: WebSocket;
  hints: any[];
  opened: Promise<boolean>;
  closed: Promise<number>;
}

/** 连接并记录收到的消息；opened 在 open 时为 true、未打开就关闭时为 false。 */
function probe(srv: TestServer, protocols: string[], query = ''): Probe {
  const ws = new WebSocket(`${srv.url.replace(/^http/, 'ws')}${WS_PATH}${query}`, protocols);
  sockets.push(ws);
  const hints: any[] = [];
  ws.onmessage = (e) => hints.push(JSON.parse(String(e.data)));
  let wasOpen = false;
  const opened = new Promise<boolean>((res) => {
    ws.addEventListener('open', () => ((wasOpen = true), res(true)));
    ws.addEventListener('close', () => res(wasOpen));
  });
  const closed = new Promise<number>((res) => ws.addEventListener('close', (e) => res((e as CloseEvent).code)));
  return { ws, hints, opened, closed };
}

const waitFor = async (cond: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await Bun.sleep(5);
  return cond();
};

async function realtimeServer() {
  s = await startTestServer({}, { realtime: true });
  patchSettings(s.db, { realtime: 'websocket' });
  const admin = api(s, await s.login('admin', '7410'));
  const project = (await admin.post('/projects', { code: 'game', name: '游戏' })).body.project;
  const human = (await admin.post('/members', { name: 'A', kind: 'human', password: 'pass-a' })).body.member;
  const agentId = (await admin.get('/members')).body.members.find((m: any) => m.ownerId === human.id).id;
  await admin.put(`/projects/${project.id}/roles`, { roles: [{ memberId: human.id, role: 'member' }] });
  const token = await s.agentToken(agentId);
  return { s, admin, project, human, agentId, token };
}

test('设置为轮询（默认）时拒绝 WebSocket 升级', async () => {
  s = await startTestServer({}, { realtime: true });
  const token = await s.login('admin', '7410');
  const p = probe(s, ['matriarch', `matriarch.${token}`]);
  expect(await p.opened).toBe(false);
});

test('令牌无效 → 升级被拒绝；有效令牌 → 连接成功且选定子协议 matriarch（不回显令牌）', async () => {
  const ctx = await realtimeServer();
  const bad = probe(ctx.s, ['matriarch', 'matriarch.not-a-token']);
  expect(await bad.opened).toBe(false);
  const none = probe(ctx.s, ['matriarch', 'matriarch.']);
  expect(await none.opened).toBe(false);
  const ok = probe(ctx.s, ['matriarch', `matriarch.${ctx.token}`]);
  expect(await ok.opened).toBe(true);
  expect(ok.ws.protocol).toBe('matriarch');
});

test('通知投递后 100 毫秒内收到提示，提示只有类型、不含内容；同一轮的多条投递合并为一次', async () => {
  const ctx = await realtimeServer();
  const p = probe(ctx.s, ['matriarch', `matriarch.${ctx.token}`]);
  expect(await p.opened).toBe(true);
  const t0 = Date.now();
  deliver(ctx.s.db, ctx.agentId, 'memory-active', { memoryId: 'x', title: '机密标题' });
  deliver(ctx.s.db, ctx.agentId, 'updated', { memoryId: 'y', title: '机密标题二' });
  expect(await waitFor(() => p.hints.length > 0, 100)).toBe(true);
  expect(Date.now() - t0).toBeLessThan(100);
  await Bun.sleep(30);
  expect(p.hints).toEqual([{ type: 'notification' }]);
  // 别人的通知不推给我
  deliver(ctx.s.db, ctx.human.id, 'memory-active', { memoryId: 'z' });
  await Bun.sleep(30);
  expect(p.hints).toEqual([{ type: 'notification' }]);
});

test('订阅项目后记忆变更推送 sync 提示；无权读取的项目拒绝订阅', async () => {
  const ctx = await realtimeServer();
  const p = probe(ctx.s, ['matriarch', `matriarch.${ctx.token}`], `?project=${ctx.project.id}`);
  expect(await p.opened).toBe(true);
  insertMemory(ctx.s.db, newMemory(ctx.s, ctx.project.id, { authorId: ctx.human.id }), sys);
  expect(await waitFor(() => p.hints.some((h) => h.type === 'sync'), 100)).toBe(true);
  for (const h of p.hints) expect(Object.keys(h)).toEqual(['type']);

  const other = (await ctx.admin.post('/projects', { code: 'secret', name: '机密' })).body.project;
  const denied = probe(ctx.s, ['matriarch', `matriarch.${ctx.token}`], `?project=${other.id}`);
  expect(await denied.opened).toBe(false);
});

test('首条消息认证：有效令牌后收到提示；无效令牌被关闭（4401）', async () => {
  const ctx = await realtimeServer();
  const p = probe(ctx.s, []);
  expect(await p.opened).toBe(true);
  p.ws.send(JSON.stringify({ type: 'auth', token: ctx.token }));
  await Bun.sleep(30);
  deliver(ctx.s.db, ctx.agentId, 'memory-active', {});
  expect(await waitFor(() => p.hints.length > 0, 100)).toBe(true);

  const bad = probe(ctx.s, []);
  expect(await bad.opened).toBe(true);
  bad.ws.send(JSON.stringify({ type: 'auth', token: 'nope' }));
  expect(await bad.closed).toBe(4401);
  const junk = probe(ctx.s, []);
  expect(await junk.opened).toBe(true);
  junk.ws.send('not json');
  expect(await junk.closed).toBe(4401);
});

test('令牌被吊销后，下一次提示前关闭连接（4401），不再推送', async () => {
  const ctx = await realtimeServer();
  const p = probe(ctx.s, ['matriarch', `matriarch.${ctx.token}`]);
  expect(await p.opened).toBe(true);
  revokeToken(ctx.s.db, ctx.token);
  deliver(ctx.s.db, ctx.agentId, 'memory-active', {});
  expect(await p.closed).toBe(4401);
  expect(p.hints).toEqual([]);
});
