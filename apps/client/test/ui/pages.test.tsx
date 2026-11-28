import { expect, test } from 'bun:test';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { screen, setupDom } from '../../../shared/test/dom';
import { memory, stubApi } from '../../../server/test/web/stub';
import type { LocalClient } from '../../web/api';
import { App } from '../../web/app';

setupDom();

const human = { id: 'U1', name: 'alice', kind: 'human', ownerId: null, isAdmin: false, disabled: false, gitEmails: [], isDefaultAgent: false, usingDefaultPassword: false };
const agent = { id: 'A1', name: 'alice-bot', kind: 'agent', ownerId: 'U1', isAdmin: false, disabled: false, gitEmails: [], isDefaultAgent: true, usingDefaultPassword: false };

const candidate = {
  typeId: 'T1', languageIds: ['L1'], tags: [], title: '构建缓存导致旧代码', summary: '清掉 .cache 后恢复',
  body: { problem: '改了不生效', cause: '缓存', attempts: '① 重启无效\n② 清缓存有效', solution: '清 .cache', verification: '未验证', limits: '' },
  triggers: { files: ['build.ts'], errorSignatures: [], keywords: [] }, appliesTo: [], evidence: [{ path: 'build.ts' }],
};

/** 桩：本机 /local/* 与服务端 /local/api/* 各自记录调用（"local GET /inbox"、"server POST /drafts/D1/share"）。 */
function stubClient(o: { kind?: 'human' | 'agent'; local?: Record<string, unknown>; server?: Record<string, unknown> } = {}) {
  const me = o.kind === 'agent' ? agent : human;
  const server = stubApi({ kind: o.kind }, {
    'GET /me': { member: me, roles: [{ projectId: 'P1', code: 'game', name: '游戏', role: 'member' }], ownedAgents: o.kind === 'agent' ? [] : [agent] },
    'GET /capture/quota': { used: 1, limit: 20 },
    'GET /favorites': { entries: [] },
    ...o.server,
  });
  const calls: string[] = [];
  const inbox = [
    { id: 'N1', kind: 'returned-to-author', payload: { score: 62, comments: '缺少验证', candidate }, createdAt: '2026-11-28T10:00:00Z' },
    { id: 'N2', kind: 'capture-reminder', payload: { sessionKey: 'S2' }, createdAt: '2026-11-28T09:00:00Z' },
  ];
  const personal: unknown[] = [];
  const data: Record<string, unknown> = {
    'GET /context': { project: 'game', repoRoot: '/repo', projectId: 'P1', profile: { name: 'alice', kind: me.kind, server: 'http://s' } },
    'GET /inbox': () => ({ items: inbox }),
    'GET /personal': () => ({ memories: personal }),
    'GET /diff': { files: ['build.ts'], added: 3, removed: 1, bytes: 100, commits: [{ sha: 'abcdef1234', message: 'fix build' }] },
    'GET /sessions': { sessions: [
      { tool: 'claude', id: 'S1', title: '修首页', at: '2026-11-28T08:00:00Z', turns: 4 },
      { tool: 'codex', id: 'S2', title: '修构建缓存', at: '2026-11-28T09:00:00Z', turns: 9 },
    ] },
    'GET /evidence/M1': { status: 'ok', missing: [] },
    'POST /drafts': { draft: { id: 'D1', worth: true, candidate, similar: [] } },
    'POST /inbox/N1/save': () => {
      const n = inbox.findIndex((x) => x.id === 'N1');
      inbox.splice(n, 1);
      personal.push({ id: 'P-1', file: 'p1.md', title: candidate.title, summary: candidate.summary, createdAt: '', body: candidate.body, evidence: [] });
      return { ok: true };
    },
    ...o.local,
  };
  const call = async (method: string, path: string, body?: unknown): Promise<any> => {
    calls.push(`local ${method} ${path}`);
    const key = `${method} ${path.split('?')[0]}`;
    if (!(key in data)) throw Object.assign(new Error(`no local stub for ${key}`), { status: 404, code: 'NOT_FOUND' });
    const v = data[key];
    return structuredClone(typeof v === 'function' ? (v as (b?: unknown) => unknown)(body) : v);
  };
  const client: LocalClient = {
    server: server.api,
    local: { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), put: (p) => call('PUT', p), patch: (p) => call('PATCH', p), del: (p) => call('DELETE', p) },
  };
  return { client, localCalls: calls, serverCalls: server.calls };
}

function renderAt(path: string, o: Parameters<typeof stubClient>[0] = {}) {
  window.history.replaceState(null, '', path);
  const stub = stubClient(o);
  render(<App client={stub.client} lang="zh" />);
  return stub;
}

test('创建记忆：验证写"未验证"时共享按钮不可用，只能存为个人记忆或丢弃', async () => {
  const { localCalls } = renderAt('/capture');
  fireEvent.click(await screen().findByRole('button', { name: '创建记忆' }));
  expect(await screen().findByDisplayValue('构建缓存导致旧代码')).toBeTruthy();
  expect(localCalls).toContain('local POST /drafts');
  const share = screen().getByRole('button', { name: '共享' }) as HTMLButtonElement;
  expect(share.disabled).toBe(true);
  expect(screen().getByRole('alert').textContent).toContain('验证');
  expect((screen().getByRole('button', { name: '只存为个人记忆' }) as HTMLButtonElement).disabled).toBe(false);

});

test('创建记忆：验证结果已填写时共享按钮可用，共享带上修改后的候选', async () => {
  // 服务端草稿里的候选带 projectId/authorId 等字段；共享时只能回传可编辑字段（服务端 edits 是严格 schema）
  const verified = { ...candidate, projectId: 'P1', authorId: 'U1', tool: null, source: { kind: 'web', ref: '' }, threadId: null, body: { ...candidate.body, verification: '本地构建 3 次均为新代码' } };
  let sent: any = null;
  const { serverCalls } = renderAt('/capture', {
    local: { 'POST /drafts': { draft: { id: 'D1', worth: true, candidate: verified, similar: [] } } },
    server: { 'POST /drafts/D1/share': (body: any) => ((sent = body), { kind: 'pending', memoryId: 'M9' }) },
  });
  fireEvent.click(await screen().findByRole('button', { name: '创建记忆' }));
  const share = (await screen().findByRole('button', { name: '共享' })) as HTMLButtonElement;
  expect(share.disabled).toBe(false);
  expect(screen().queryByRole('alert')).toBeNull();
  fireEvent.click(share);
  expect(await screen().findByText('已提交，等待批准')).toBeTruthy();
  expect(serverCalls).toContain('POST /drafts/D1/share');
  expect(Object.keys(sent.edits).sort()).toEqual(['appliesTo', 'body', 'evidence', 'languageIds', 'summary', 'tags', 'title', 'triggers', 'typeId']);
});

test('Agent 档案下项目记忆页不显示点赞按钮；人类档案显示', async () => {
  renderAt('/project?id=M1', { kind: 'agent' });
  expect(await screen().findByRole('button', { name: /收藏/ })).toBeTruthy();
  expect(screen().queryByRole('button', { name: /点赞/ })).toBeNull();
  expect(screen().getAllByText(memory.title).length).toBeGreaterThan(0);
});

test('人类档案下项目记忆页显示点赞按钮', async () => {
  renderAt('/project?id=M1', { kind: 'human' });
  expect(await screen().findByRole('button', { name: /点赞/ })).toBeTruthy();
});

test('退回的候选"存为个人记忆"后个人记忆列表多一条，且没有任何服务端写请求', async () => {
  const { localCalls, serverCalls } = renderAt('/inbox');
  fireEvent.click(await screen().findByRole('button', { name: '存为个人记忆' }));
  await waitFor(() => expect(localCalls).toContain('local POST /inbox/N1/save'));
  await waitFor(() => expect(screen().queryByRole('button', { name: '存为个人记忆' })).toBeNull());
  expect(serverCalls.filter((c) => !c.startsWith('GET '))).toEqual([]);

  fireEvent.click(screen().getByRole('link', { name: /个人记忆/ }));
  expect(await screen().findByRole('button', { name: candidate.title })).toBeTruthy();
});

test('会话提醒"去创建"跳到创建页并预选该会话', async () => {
  renderAt('/inbox');
  fireEvent.click(await screen().findByRole('button', { name: '去创建' }));
  const box = (await screen().findByRole('checkbox', { name: '修构建缓存' })) as HTMLInputElement;
  await waitFor(() => expect(box.checked).toBe(true));
  expect((screen().getByRole('checkbox', { name: '修首页' }) as HTMLInputElement).checked).toBe(false);
});

const longSummary = '上周新增 12 条记忆，合并 3 组重复，删除 2 条过时记忆；抽查 5 张，推翻 1 张。漏召回 2 次已改写触发词。整理 AI 本周共调用模型 9 次。下周建议复审"构建缓存"相关的 4 条低分记忆。';
const phase2Inbox = [
  { id: 'N7', kind: 'weekly-brief', payload: { briefId: 'B1', week: '2026-W48', summary: longSummary, extra: { ignored: true } }, createdAt: '2026-11-30T09:00:00Z' },
  { id: 'N8', kind: 'weekly-brief', payload: { briefId: 'B0', week: '2026-W47' }, createdAt: '2026-11-23T09:00:00Z' },
  { id: 'N5', kind: 'promoted', payload: { memoryId: 'M1', title: '团队标准：TopBar 订阅规范', fromId: 'M0', fromTitle: 'TopBar 刷新闪烁', projectId: 'P1' }, createdAt: '2026-11-28T11:00:00Z' },
  { id: 'N6', kind: 'overturned', payload: { spotCheckId: 'SC1', memoryId: 'M1', title: 'TopBar 刷新闪烁', projectId: 'P1', action: 'delete', role: 'curator', note: '这条还有用' }, createdAt: '2026-11-28T12:00:00Z' },
];

test('收件箱显示每周简报摘要并可展开；可到后台查看完整简报', async () => {
  const opened: string[] = [];
  const prevOpen = window.open;
  window.open = ((url: string) => (opened.push(url), null)) as typeof window.open;
  let sent: any = null;
  try {
    renderAt('/inbox', { local: { 'GET /inbox': { items: phase2Inbox }, 'POST /handoff': (b: any) => ((sent = b), { url: 'http://s/briefs/B1?handoff=x' }) } });
    expect(await screen().findByText(/2026-W48/)).toBeTruthy();
    expect(screen().getByText(/上周新增 12 条记忆/)).toBeTruthy();
    expect(screen().queryByText(longSummary)).toBeNull();
    expect(screen().getAllByRole('button', { name: '展开' })).toHaveLength(1);
    fireEvent.click(screen().getByRole('button', { name: '展开' }));
    expect(await screen().findByText(longSummary)).toBeTruthy();
    fireEvent.click(screen().getByRole('button', { name: '收起' }));
    await waitFor(() => expect(screen().queryByText(longSummary)).toBeNull());

    expect(screen().getAllByRole('button', { name: /在后台查看/ })).toHaveLength(2);
    fireEvent.click(screen().getAllByRole('button', { name: /在后台查看/ })[0]!);
    await waitFor(() => expect(opened).toEqual(['http://s/briefs/B1?handoff=x']));
    expect(sent).toEqual({ to: '/briefs/B1' });
  } finally {
    window.open = prevOpen;
  }
});

test('收件箱：升级为团队标准显示来源并跳到新标准；被推翻显示角色、动作与说明', async () => {
  renderAt('/inbox', { local: { 'GET /inbox': { items: phase2Inbox } } });
  expect(await screen().findByText(/「TopBar 刷新闪烁」已升级为团队标准/)).toBeTruthy();
  expect(screen().getByText(/整理 AI 的「删除」被人工抽查推翻/)).toBeTruthy();
  expect(screen().getByText(/这条还有用/)).toBeTruthy();
  fireEvent.click(screen().getByRole('link', { name: '团队标准：TopBar 订阅规范' }));
  await waitFor(() => expect(window.location.pathname).toBe('/project'));
  expect(window.location.search).toBe('?id=M1');
});

const detail = (m: unknown) => ({ memory: m, thread: [], likes: { total: 0, inherited: 0, likers: [] }, feedback: { useful: 0, useless: 0, wrong: 0 }, favorite: false });

test('规则命中页：列出命中，标为误报走本机接口（同时记本机）', async () => {
  const hits = [
    { id: 'H1', memoryId: 'M1', memoryTitle: '金额用整数分', file: 'src/pay.ts', line: 2, excerpt: 'a.toFixed(2)', falsePositive: false, createdAt: '2026-11-29T10:00:00Z' },
    { id: 'H2', memoryId: 'M1', memoryTitle: '金额用整数分', file: 'src/b.ts', line: 5, excerpt: 'b.toFixed(2)', falsePositive: true, createdAt: '2026-11-29T09:00:00Z' },
  ];
  const stub = renderAt('/rule-hits', { server: { 'GET /rule-hits': { hits } }, local: { 'POST /rule-hits/false-positive': { marked: 1 } } });
  expect(await screen().findByText('src/pay.ts:2')).toBeTruthy();
  expect(screen().getByText('已标误报')).toBeTruthy();
  fireEvent.click(screen().getByRole('button', { name: '标为误报' }));
  await waitFor(() => expect(stub.localCalls).toContain('local POST /rule-hits/false-positive'));
});

test('规则命中页：Agent 认为误报的命中标出"待确认"，人类可确认', async () => {
  const hits = [
    { id: 'H3', memoryId: 'M1', memoryTitle: '金额用整数分', file: 'src/c.ts', line: 7, excerpt: 'c.toFixed(2)', falsePositive: false, falsePositiveSuggested: true, createdAt: '2026-11-29T10:00:00Z' },
  ];
  const stub = renderAt('/rule-hits', { server: { 'GET /rule-hits': { hits } }, local: { 'POST /rule-hits/false-positive': { marked: 1, confirmed: true } } });
  expect(await screen().findByText('Agent 认为误报，待确认')).toBeTruthy();
  fireEvent.click(screen().getByRole('button', { name: '确认误报' }));
  await waitFor(() => expect(stub.localCalls).toContain('local POST /rule-hits/false-positive'));
});

test('记忆详情显示健康分与分项；健康分为空时不显示', async () => {
  const healthy = { ...memory, health: 72, healthParts: { review: 80, usage: 60, evidence: 100, freshness: 50 } };
  renderAt('/project?id=M1', { server: { 'GET /memories/M1': detail(healthy) } });
  expect(await screen().findByText('健康分 72')).toBeTruthy();
  expect(screen().getByText(/复审 80 · 使用 60 · 证据 100 · 新鲜度 50/)).toBeTruthy();
  cleanup();
  renderAt('/project?id=M1', { server: { 'GET /memories/M1': detail({ ...memory, health: null, healthParts: null }) } });
  expect(await screen().findByRole('button', { name: /收藏/ })).toBeTruthy();
  expect(screen().queryByText(/健康分/)).toBeNull();
});
