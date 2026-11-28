import { expect, test } from 'bun:test';
import { fireEvent, render, waitFor } from '@testing-library/react';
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
  const call = async (method: string, path: string): Promise<any> => {
    calls.push(`local ${method} ${path}`);
    const key = `${method} ${path.split('?')[0]}`;
    if (!(key in data)) throw Object.assign(new Error(`no local stub for ${key}`), { status: 404, code: 'NOT_FOUND' });
    const v = data[key];
    return structuredClone(typeof v === 'function' ? (v as () => unknown)() : v);
  };
  const client: LocalClient = {
    server: server.api,
    local: { get: (p) => call('GET', p), post: (p) => call('POST', p), put: (p) => call('PUT', p), patch: (p) => call('PATCH', p), del: (p) => call('DELETE', p) },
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
