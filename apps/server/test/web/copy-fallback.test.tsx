// 局域网 http://192.168.x.x 不是安全上下文，navigator.clipboard 不存在：复制按钮必须退回 execCommand('copy')，
// 再不行就选中命令文字并明确提示手动复制，不能静默无反应。
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { screen, setupDom } from '../../../shared/test/dom';
import { App } from '../../web/app';
import { stubApi } from './stub';

setupDom();

const UNIX = 'curl -fsSL "http://192.168.1.10:8741/install.sh" | sh';
const human = { id: 'U1', name: 'admin', kind: 'human', ownerId: null, isAdmin: true, disabled: false, gitEmails: [], isDefaultAgent: false, usingDefaultPassword: false };
const agent = { id: 'A1', name: 'admin-bot', kind: 'agent', ownerId: 'U1', isAdmin: false, disabled: false, gitEmails: [], isDefaultAgent: true, usingDefaultPassword: false };
const info = {
  version: '0.1.0',
  serverUrl: 'http://192.168.1.10:8741',
  platforms: [{ key: 'linux-x64', file: 'matriarch-linux-x64', available: true, size: 1 }],
  commands: { unix: UNIX, windows: 'irm "http://192.168.1.10:8741/install.ps1" | iex' },
};

let execResult = true;
let execCalls: { cmd: string; selected: string; inDom: boolean }[] = [];
const originalExec = (document as any).execCommand;

beforeEach(() => {
  execResult = true;
  execCalls = [];
  // 非安全上下文：没有 navigator.clipboard
  Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value: (cmd: string) => {
      const el = document.activeElement as HTMLTextAreaElement | null;
      const selected = el && el.tagName === 'TEXTAREA' ? el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0) : '';
      execCalls.push({ cmd, selected, inDom: !!el && document.body.contains(el) });
      return execResult;
    },
  });
});
afterEach(() => {
  Object.defineProperty(document, 'execCommand', { configurable: true, value: originalExec });
});

function renderMembers(extra: Record<string, unknown> = {}) {
  window.history.replaceState(null, '', '/members');
  const stub = stubApi({}, { 'GET /members': { members: [human, agent] }, 'GET /install-info': info, ...extra });
  render(<App api={stub.api} lang="zh" />);
}

test('没有 navigator.clipboard 时用隐藏 textarea + execCommand 复制，按钮显示「已复制」，textarea 用后移除', async () => {
  renderMembers();
  const card = within(await screen().findByRole('region', { name: '员工安装' }));
  fireEvent.click(card.getByRole('button', { name: '复制 macOS / Linux 命令' }));
  await waitFor(() => expect(execCalls).toEqual([{ cmd: 'copy', selected: UNIX, inDom: true }]));
  await waitFor(() => expect(card.getAllByText('已复制').length).toBe(1));
  expect(document.querySelectorAll('textarea').length).toBe(0);
  expect(card.queryByText(/已选中/)).toBeNull();
});

test('execCommand 也失败时：选中命令文字，并显示「已选中，请按 Ctrl+C / ⌘C 复制」', async () => {
  execResult = false;
  renderMembers();
  const card = within(await screen().findByRole('region', { name: '员工安装' }));
  fireEvent.click(card.getByRole('button', { name: '复制 macOS / Linux 命令' }));
  expect(await card.findByText('已选中，请按 Ctrl+C / ⌘C 复制')).toBeTruthy();
  expect(window.getSelection()?.toString()).toBe(UNIX);
  expect(card.queryByText('已复制')).toBeNull();
  expect(document.querySelectorAll('textarea').length).toBe(0);
});

test('navigator.clipboard.writeText 被拒绝时同样退回 execCommand', async () => {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('NotAllowedError'); } }, configurable: true });
  renderMembers();
  const card = within(await screen().findByRole('region', { name: '员工安装' }));
  fireEvent.click(card.getByRole('button', { name: '复制 Windows 命令' }));
  await waitFor(() => expect(execCalls.map((c) => c.selected)).toEqual([info.commands.windows]));
  await waitFor(() => expect(card.getAllByText('已复制').length).toBe(1));
});

test('一次性令牌的复制按钮走同一套退回逻辑', async () => {
  execResult = false;
  renderMembers({ 'POST /members/A1/tokens': { token: 'mt_secret_once_123' } });
  fireEvent.click(await screen().findByRole('button', { name: '生成令牌' }));
  const alert = within(await screen().findByRole('alert'));
  fireEvent.click(alert.getByRole('button', { name: '复制' }));
  expect(await alert.findByText('已选中，请按 Ctrl+C / ⌘C 复制')).toBeTruthy();
  expect(window.getSelection()?.toString()).toBe('mt_secret_once_123');
  execResult = true;
  fireEvent.click(alert.getByRole('button', { name: '复制' }));
  await waitFor(() => expect(alert.getByRole('button', { name: '已复制' })).toBeTruthy());
  expect(alert.queryByText(/已选中/)).toBeNull();
});
