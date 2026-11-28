import { expect, test } from 'bun:test';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { screen, setupDom } from '../../../shared/test/dom';
import { App } from '../../web/app';
import { stubApi } from './stub';

setupDom();

const settings = {
  executionMode: 'confirm', recall: { perInjectMax: 3, perSessionMax: 12, getMemoryPerSession: 8, bodyMaxChars: 4000 }, ciFallback: {}, captureDailyLimit: 20,
  readLogRetentionDays: 90, pollSeconds: 30, aiPaused: false, aiLimits: { perRun: 50, perDay: 200 }, realtime: 'poll',
};

test('设置页：通知提示方式切换为 WebSocket 后 PATCH 只含 realtime', async () => {
  window.history.replaceState(null, '', '/settings');
  const { api, bodyOf } = stubApi({}, { 'GET /settings': { settings } });
  render(<App api={api} lang="zh" />);
  const ws = await screen().findByLabelText('WebSocket 实时提示（断开时自动回到轮询）');
  expect((screen().getByLabelText('定时轮询') as HTMLInputElement).checked).toBe(true);
  fireEvent.click(ws);
  fireEvent.click(screen().getByRole('button', { name: '保存设置' }));
  await waitFor(() => expect(bodyOf('PATCH /settings')).toEqual({ realtime: 'websocket' }));
});
