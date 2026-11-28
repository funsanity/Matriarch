import { expect, test } from 'bun:test';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { screen, setupDom } from '../../../shared/test/dom';
import { App } from '../../web/app';
import type { Api } from '../../web/api';
import { memory, stubApi, type Opts } from './stub';

setupDom();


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
