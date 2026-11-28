import { expect, test } from 'bun:test';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { screen, setupDom } from '../../../shared/test/dom';
import { App } from '../../web/app';
import { stubApi } from './stub';

setupDom();

const agent = { id: 'A1', name: 'admin-bot', kind: 'agent', ownerId: 'U1', isAdmin: false, disabled: false, gitEmails: [], isDefaultAgent: true, usingDefaultPassword: false };
const human = { id: 'U1', name: 'admin', kind: 'human', ownerId: null, isAdmin: true, disabled: false, gitEmails: ['admin@x.com'], isDefaultAgent: false, usingDefaultPassword: false };

function renderAt(path: string, extra: Record<string, unknown> = {}) {
  window.history.replaceState(null, '', path);
  const stub = stubApi({}, extra);
  const view = render(<App api={stub.api} lang="zh" />);
  return { ...stub, view };
}

test('成员页：区分人和 Agent；生成令牌只显示一次，重新打开页面后看不到', async () => {
  const { view, calls } = renderAt('/members', {
    'GET /members': { members: [human, agent] },
    'POST /members/A1/tokens': { token: 'mt_secret_once_123' },
  });
  expect(await screen().findByText('admin-bot')).toBeTruthy();
  expect(screen().getAllByText(/负责人/).length).toBeGreaterThan(0);
  fireEvent.click(screen().getByRole('button', { name: '生成令牌' }));
  expect(await screen().findByText('mt_secret_once_123')).toBeTruthy();
  expect(calls).toContain('POST /members/A1/tokens');
  view.unmount();
  renderAt('/members', { 'GET /members': { members: [human, agent] } });
  expect(await screen().findByText('admin-bot')).toBeTruthy();
  expect(screen().queryByText('mt_secret_once_123')).toBeNull();
});

test('类型页：删除弹窗未选迁移目标时确认按钮不可用；选择后可用并带 migrateTo', async () => {
  const { calls } = renderAt('/types', {
    'GET /types': { types: [
      { id: 'T1', name: '踩坑', threshold: 85, approval: 'approver', expireDays: null, personal: false, builtin: true },
      { id: 'T2', name: '自定义', threshold: 85, approval: 'human', expireDays: 30, personal: false, builtin: false },
    ] },
  });
  fireEvent.click((await screen().findAllByRole('button', { name: '删除' }))[0]!);
  const confirm = await screen().findByRole('button', { name: '确认删除' });
  expect((confirm as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen().getByLabelText('迁移到'), { target: { value: 'T1' } });
  expect((screen().getByRole('button', { name: '确认删除' }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen().getByRole('button', { name: '确认删除' }));
  await waitFor(() => expect(calls.some((c) => c.startsWith('DELETE /types/T2?') && c.includes('migrateTo=T1'))).toBe(true));
});

test('模型页：密钥只写不读，显示 ••••；命令行模式显示"上下文可能不干净"', async () => {
  renderAt('/models', {
    'GET /models': {
      models: { generator: { kind: 'anthropic-api', apiKey: '••••', model: 'claude-opus-5-5' }, reviewer: { kind: 'codex-cli' }, curator: null },
      labels: { generator: 'Anthropic API（claude-opus-5-5）', reviewer: 'Codex 命令行（上下文可能不干净）', curator: null },
    },
  });
  const key = (await screen().findByLabelText('生成 API 密钥')) as HTMLInputElement;
  expect(key.value).toBe('');
  expect(key.placeholder).toContain('••••');
  expect(screen().getAllByText(/上下文可能不干净/).length).toBeGreaterThan(0);
});

test('通知页：关闭某一行后发出 PUT /notification-config', async () => {
  const { calls } = renderAt('/notifications', {
    'GET /notification-config': { config: { deleted: { enabled: true, recipients: ['author', 'favoriters'] }, 'ai-paused': { enabled: true, recipients: ['admins'] } } },
  });
  const toggle = await screen().findByLabelText('启用：被删除');
  fireEvent.click(toggle);
  await waitFor(() => expect(calls).toContain('PUT /notification-config'));
});

test('设置页：分组显示执行模式、召回预算、CI 兜底、保留期、轮询间隔、AI 上限', async () => {
  renderAt('/settings', {
    'GET /settings': { settings: { executionMode: 'confirm', recall: { perInjectMax: 3, perSessionMax: 12, getMemoryPerSession: 8, bodyMaxChars: 4000 }, ciFallback: {}, captureDailyLimit: 20, readLogRetentionDays: 90, pollSeconds: 30, aiPaused: false, aiLimits: { perRun: 50, perDay: 200 } } },
  });
  for (const label of ['执行模式', '召回预算', 'CI 兜底', '保留期', '轮询间隔', 'AI 上限']) expect(await screen().findByText(label)).toBeTruthy();
});
