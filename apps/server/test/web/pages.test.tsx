import { expect, test } from 'bun:test';
import { fireEvent, render, waitFor } from '@testing-library/react';
import type { Memory } from '@matriarch/shared/types';
import { screen, setupDom } from '../../../shared/test/dom';
import { App } from '../../web/app';
import type { Api } from '../../web/api';

setupDom();

const memory: Memory = {
  id: 'M1', projectId: 'P1', typeId: 'T1', languageIds: ['L1'], tags: [], title: 'TopBar 刷新闪烁', summary: '重复订阅导致闪烁',
  body: { problem: '闪烁', cause: '重复订阅', attempts: '① 加节流，无效\n② 改单例，仍闪\n③ 日志发现订阅两次', solution: '取消订阅', verification: '切换 50 次无闪烁', limits: '' },
  triggers: { files: ['src/TopBar.ts'], errorSignatures: [], keywords: [] }, appliesTo: [], status: 'active', authorId: 'U1', tool: 'claude',
  source: { kind: 'agent', ref: '' }, evidence: [{ path: 'src/TopBar.ts' }], review: { score: 91, comments: '', model: 'fake' }, version: 1,
  threadId: null, mergedInto: null, approvedBy: 'U1', createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-28T00:00:00Z', expiresAt: null,
};

interface Opts { kind?: 'human' | 'agent'; defaultPassword?: boolean; aiPaused?: boolean }

/** 桩 API：按 "METHOD /path"（不含查询串）返回固定数据，并记录所有调用。 */
function stubApi(o: Opts = {}) {
  const calls: string[] = [];
  const me = { id: 'U1', name: 'admin', kind: o.kind ?? 'human', ownerId: o.kind === 'agent' ? 'H1' : null, isAdmin: true, disabled: false, gitEmails: [], isDefaultAgent: false, usingDefaultPassword: !!o.defaultPassword };
  const data: Record<string, unknown> = {
    'GET /me': { member: me, roles: [{ projectId: 'P1', code: 'game', name: '游戏', role: 'admin' }], ownedAgents: [] },
    'GET /projects': { projects: [{ id: 'P1', code: 'game', name: '游戏', builtin: false }, { id: 'P0', code: 'public', name: '公共知识库', builtin: true }] },
    'GET /settings': { settings: { aiPaused: !!o.aiPaused, pollSeconds: 30 } },
    'GET /stats': { avoided: 7, missed: 1, created: 4, netChange: -2, topUseful: [{ id: 'M1', title: memory.title, avoided: 5 }], pendingEvents: 3, aiPaused: !!o.aiPaused },
    'GET /types': { types: [{ id: 'T1', name: '踩坑', threshold: 85, approval: 'approver', expireDays: null, personal: false, builtin: true }] },
    'GET /languages': { languages: [{ id: 'L1', name: 'TypeScript' }] },
    'GET /memories': { memories: [memory], total: 1 },
    'GET /memories/M1': { memory, thread: [], likes: { total: 2, inherited: 0, likers: [] }, feedback: { useful: 3, useless: 0, wrong: 0 }, favorite: false },
    'GET /memories/M1/versions': { versions: [] },
    'GET /memories/M1/reads': { reads: [], avoided: 5 },
    'GET /audit': { entries: [] },
    'GET /ranking': { items: [{ id: 'M1', projectId: 'P1', title: memory.title, value: 9 }] },
    'GET /events': { events: [] },
    'GET /recycle': { memories: [] },
    'GET /reads': { reads: [], titles: {} },
    'GET /members': { members: [me] },
  };
  const call = async (method: string, path: string, body?: unknown) => {
    calls.push(`${method} ${path}`);
    const key = `${method} ${path.split('?')[0]}`;
    if (key in data) return structuredClone(data[key]);
    if (method !== 'GET') return { ok: true, body };
    throw Object.assign(new Error(`no stub for ${key}`), { status: 404, code: 'NOT_FOUND' });
  };
  const api: Api = {
    get: (p) => call('GET', p) as any,
    post: (p, b) => call('POST', p, b) as any,
    put: (p, b) => call('PUT', p, b) as any,
    patch: (p, b) => call('PATCH', p, b) as any,
    del: (p) => call('DELETE', p) as any,
  };
  return { api, calls };
}

function renderApp(path: string, o: Opts = {}) {
  window.history.replaceState(null, '', path);
  const stub = stubApi(o);
  render(<App api={stub.api} lang="zh" />);
  return stub;
}

test('默认密码时显示提醒条', async () => {
  renderApp('/', { defaultPassword: true });
  expect(await screen().findByText(/你正在使用默认密码/)).toBeTruthy();
});

test('首页显示本周价值数字与最有用记忆', async () => {
  renderApp('/');
  expect(await screen().findByText('7')).toBeTruthy();
  expect(screen().getByText('避坑')).toBeTruthy();
  expect(await screen().findByText(memory.title)).toBeTruthy();
});

test('记忆详情显示试错时间线', async () => {
  renderApp('/memories?id=M1');
  expect(await screen().findByText('定位原因')).toBeTruthy();
  expect(screen().getByText('日志发现订阅两次')).toBeTruthy();
});

test('AI 暂停时：人类管理员看得到"解除暂停"，Agent 身份的管理员看不到', async () => {
  renderApp('/', { aiPaused: true });
  expect(await screen().findByRole('button', { name: '解除暂停' })).toBeTruthy();
  const { cleanup } = await import('@testing-library/react');
  cleanup();
  renderApp('/', { aiPaused: true, kind: 'agent' });
  expect((await screen().findAllByText(/AI 自动操作已暂停/)).length).toBeGreaterThan(0);
  expect(screen().queryByRole('button', { name: '解除暂停' })).toBeNull();
});

test('记忆页切换英文后筛选标签为英文', async () => {
  renderApp('/memories');
  expect(await screen().findByRole('button', { name: '已生效' })).toBeTruthy();
  fireEvent.click(screen().getByRole('button', { name: /English/ }));
  expect(await screen().findByRole('button', { name: 'Active' })).toBeTruthy();
});

test('排行切到"避坑次数"时调用 /ranking?by=avoided', async () => {
  const { calls } = renderApp('/ranking');
  fireEvent.click(await screen().findByRole('button', { name: '避坑次数' }));
  await waitFor(() => expect(calls.some((c) => c.startsWith('GET /ranking?') && c.includes('by=avoided'))).toBe(true));
});

test('未登录时显示登录页', async () => {
  window.history.replaceState(null, '', '/');
  const stub = stubApi();
  const api: Api = { ...stub.api, get: (p: string) => (p === '/me' ? Promise.reject(Object.assign(new Error('x'), { status: 401, code: 'UNAUTHENTICATED' })) : stub.api.get(p)) as any };
  render(<App api={api} lang="zh" />);
  expect(await screen().findByRole('button', { name: '登录' })).toBeTruthy();
});
