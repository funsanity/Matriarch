import { beforeEach, expect, test } from 'bun:test';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { screen, setupDom } from '../../../shared/test/dom';
import { App } from '../../web/app';
import { stubApi } from './stub';

setupDom();

const human = (id: string, name: string) => ({ id, name, kind: 'human', ownerId: null, isAdmin: false, disabled: false, gitEmails: [], isDefaultAgent: false, usingDefaultPassword: false });
const agent = { id: 'A1', name: 'alice-bot', kind: 'agent', ownerId: 'U2', isAdmin: false, disabled: false, gitEmails: [], isDefaultAgent: true, usingDefaultPassword: false };
const plat = (key: string, available: boolean) => ({ key, file: `matriarch-${key}${key.startsWith('windows') ? '.exe' : ''}`, available, size: available ? 60_000_000 : null });
const info = (available: boolean[]) => ({
  version: '0.1.0',
  serverUrl: 'http://192.168.1.10:8741',
  platforms: ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'windows-x64'].map((k, i) => plat(k, available[i]!)),
  commands: { unix: 'curl -fsSL "http://192.168.1.10:8741/install.sh" | sh', windows: 'irm "http://192.168.1.10:8741/install.ps1" | iex' },
});

let copied: string[] = [];
beforeEach(() => {
  copied = [];
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t: string) => void copied.push(t) }, configurable: true });
});

function renderMembers(extra: Record<string, unknown>) {
  window.history.replaceState(null, '', '/members');
  const stub = stubApi({}, { 'GET /members': { members: [human('U1', 'admin'), human('U2', 'alice'), human('U3', '张三'), agent] }, ...extra });
  render(<App api={stub.api} lang="zh" />);
  return stub;
}

test('成员页「员工安装」卡片：说明、两条命令可复制、各平台可用情况、停止与卸载命令', async () => {
  renderMembers({ 'GET /install-info': info([true, true, true, true, true]) });
  const card = within(await screen().findByRole('region', { name: '员工安装' }));
  expect(card.getByText(/粘贴到终端/)).toBeTruthy();
  expect(card.getAllByText(/matriarch install/).length).toBeGreaterThan(0);
  expect(card.getByText('curl -fsSL "http://192.168.1.10:8741/install.sh" | sh')).toBeTruthy();
  expect(card.getByText('irm "http://192.168.1.10:8741/install.ps1" | iex')).toBeTruthy();
  expect(card.getByText('matriarch pause')).toBeTruthy();
  expect(card.getByText('matriarch self-uninstall')).toBeTruthy();
  for (const k of ['darwin-arm64', 'linux-x64', 'windows-x64']) expect(card.getByText(new RegExp(k))).toBeTruthy();
  expect(card.queryByText(/服务端安装包里没有员工端程序/)).toBeNull();
  fireEvent.click(card.getByRole('button', { name: '复制 macOS / Linux 命令' }));
  await waitFor(() => expect(copied).toEqual(['curl -fsSL "http://192.168.1.10:8741/install.sh" | sh']));
  fireEvent.click(card.getByRole('button', { name: '复制 Windows 命令' }));
  await waitFor(() => expect(copied[1]).toBe('irm "http://192.168.1.10:8741/install.ps1" | iex'));
});

test('缺少员工端程序时警告，并列出缺的平台', async () => {
  renderMembers({ 'GET /install-info': info([true, false, true, true, false]) });
  const warn = await screen().findByText(/服务端安装包里没有员工端程序/);
  expect(warn.textContent).toContain('darwin-x64');
  expect(warn.textContent).toContain('windows-x64');
  expect(warn.textContent).not.toContain('linux-x64');
});

test('每个人类成员可复制带 ?name= 的安装命令；Agent 没有；账号名含特殊字符时用通用命令并提示', async () => {
  renderMembers({ 'GET /install-info': info([true, true, true, true, true]) });
  await screen().findByText('alice-bot');
  const buttons = await screen().findAllByRole('button', { name: '复制安装命令' });
  expect(buttons.length).toBe(3); // admin、alice、张三；Agent 没有
  const aliceRow = screen().getByText('alice').closest('tr')!;
  fireEvent.click(within(aliceRow as HTMLElement).getByRole('button', { name: '复制安装命令' }));
  const panel = within(await screen().findByRole('region', { name: 'alice 的安装命令' }));
  expect(panel.getByText('curl -fsSL "http://192.168.1.10:8741/install.sh?name=alice" | sh')).toBeTruthy();
  expect(panel.getByText('irm "http://192.168.1.10:8741/install.ps1?name=alice" | iex')).toBeTruthy();
  fireEvent.click(panel.getByRole('button', { name: '复制 Windows 命令' }));
  await waitFor(() => expect(copied).toEqual(['irm "http://192.168.1.10:8741/install.ps1?name=alice" | iex']));

  const zhRow = screen().getByText('张三').closest('tr')!;
  fireEvent.click(within(zhRow as HTMLElement).getByRole('button', { name: '复制安装命令' }));
  const zp = within(await screen().findByRole('region', { name: '张三 的安装命令' }));
  expect(zp.getByText('curl -fsSL "http://192.168.1.10:8741/install.sh" | sh')).toBeTruthy();
  expect(zp.getByText(/手动输入账号/)).toBeTruthy();
});

test('获取安装信息失败时卡片提示，成员列表照常显示', async () => {
  renderMembers({});
  expect(await screen().findByText('alice-bot')).toBeTruthy();
  expect(await screen().findByText(/无法获取员工安装信息/)).toBeTruthy();
});
