import { afterEach, expect, test } from 'bun:test';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { screen, setupDom } from '../../../shared/test/dom';
import { App } from '../../web/app';
import { stubApi, typeInto, type Opts } from './stub';

setupDom();
afterEach(() => cleanup());

function renderAt(path: string, extra: Record<string, unknown> = {}, opts: Opts = {}) {
  window.history.replaceState(null, '', path);
  const stub = stubApi(opts, extra);
  const view = render(<App api={stub.api} lang="zh" />);
  return { ...stub, view };
}

test('回收站：说明保留天数，每条显示自动删除时间；随项目删除的显示"随项目"', async () => {
  renderAt('/recycle', {
    'GET /recycle': {
      retentionDays: 10,
      memories: [
        { id: 'M1', projectId: 'P1', title: '单条删除', deletedAt: '2026-11-28T00:00:00Z', autoPurgeAt: '2026-12-08T00:00:00Z' },
        { id: 'M2', projectId: 'P1', title: '随项目删除', deletedAt: '2026-11-27T00:00:00Z', autoPurgeAt: null },
      ],
    },
  });
  expect(await screen().findByText(/超过 10 天会自动彻底删除/)).toBeTruthy();
  expect(screen().getByText('自动删除')).toBeTruthy();
  expect(screen().getByText(/2026-12-08/)).toBeTruthy();
  expect(screen().getByText('随项目')).toBeTruthy();
});

test('回收站：保留天数为 0 时说明不会自动删除', async () => {
  renderAt('/recycle', { 'GET /recycle': { retentionDays: 0, memories: [] } });
  expect(await screen().findByText(/不会自动删除/)).toBeTruthy();
});

test('设置页：回收站保留天数可修改，PATCH 只含该字段', async () => {
  const settings = {
    executionMode: 'confirm', recall: { perInjectMax: 3, perSessionMax: 12, getMemoryPerSession: 8, bodyMaxChars: 4000 }, ciFallback: {}, captureDailyLimit: 20,
    readLogRetentionDays: 90, recycleRetentionDays: 15, pollSeconds: 30, aiPaused: false, aiLimits: { perRun: 50, perDay: 200 },
  };
  const { bodyOf } = renderAt('/settings', { 'GET /settings': { settings } });
  const input = (await screen().findByLabelText('回收站保留天数（0 = 不自动删除）')) as HTMLInputElement;
  expect(input.value).toBe('15');
  typeInto(input, '7');
  fireEvent.click(screen().getByRole('button', { name: '保存设置' }));
  await waitFor(() => expect(bodyOf('PATCH /settings')).toEqual({ recycleRetentionDays: 7 }));
});
