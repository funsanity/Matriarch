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

const mirrorStub = {
  mirror: { mode: 'remote', url: 'git@git.example.com:team/game-memories.git', branch: 'main' },
  status: { mode: 'remote', lastCommit: 'abc1234def5678', lastPushAt: '2026-11-29T01:00:00Z', lastError: '推送被拒绝：远程有不是 Matriarch 推送的提交', pending: 2 },
};

test('项目页：选中项目显示镜像设置与状态（最近提交、推送时间、错误、待处理）；保存调用 PUT，重新同步调用 POST', async () => {
  const { requests, bodyOf } = renderAt('/projects', { 'GET /projects/P1/mirror': mirrorStub });
  fireEvent.click((await screen().findAllByText('游戏', { selector: 'b' }))[0]!);
  expect(await screen().findByText(/推送被拒绝/)).toBeTruthy();
  expect(screen().getByText('abc1234')).toBeTruthy();
  expect(screen().getByText(/待处理 2/)).toBeTruthy();
  expect(screen().getByText(/系统不保存密码或令牌/)).toBeTruthy();
  const url = screen().getByLabelText('镜像仓库地址') as HTMLInputElement;
  expect(url.value).toBe('git@git.example.com:team/game-memories.git');
  typeInto(url, 'https://git.example.com/team/m.git');
  fireEvent.click(screen().getByRole('button', { name: '保存镜像设置' }));
  await waitFor(() => expect(bodyOf('PUT /projects/P1/mirror')).toEqual({ mode: 'remote', url: 'https://git.example.com/team/m.git', branch: 'main' }));
  fireEvent.click(screen().getByRole('button', { name: '重新全量同步' }));
  await waitFor(() => expect(requests.some((r) => r.method === 'POST' && r.path === '/projects/P1/mirror/resync')).toBe(true));
});

test('项目页：选择"不使用"时隐藏地址输入，保存时 url 为 null', async () => {
  const { bodyOf } = renderAt('/projects', { 'GET /projects/P1/mirror': mirrorStub });
  fireEvent.click((await screen().findAllByText('游戏', { selector: 'b' }))[0]!);
  const mode = (await screen().findByLabelText('镜像方式')) as HTMLSelectElement;
  fireEvent.change(mode, { target: { value: 'off' } });
  await waitFor(() => expect(screen().queryByLabelText('镜像仓库地址')).toBeNull());
  fireEvent.click(screen().getByRole('button', { name: '保存镜像设置' }));
  await waitFor(() => expect(bodyOf('PUT /projects/P1/mirror')).toEqual({ mode: 'off', url: null, branch: 'main' }));
});

test('回收站：清空时接口返回 mirrorWarning → 显示"Git 历史中仍有内容"警告', async () => {
  renderAt('/recycle', {
    'GET /recycle': { memories: [{ id: 'M9', projectId: 'P1', title: '旧记忆', deletedAt: '2026-11-28T00:00:00Z' }] },
    'POST /recycle/purge': { purged: 1, mirrorWarning: { projects: ['game'] } },
  });
  const btn = await screen().findByRole('button', { name: '清空回收站' });
  fireEvent.click(btn);
  fireEvent.click(await screen().findByRole('button', { name: /确认|清空回收站/ }));
  expect(await screen().findByText(/Git 历史中仍有内容/)).toBeTruthy();
  expect(screen().getByText(/改写历史只能由人类在仓库里执行/)).toBeTruthy();
  expect(screen().getByText(/game/)).toBeTruthy();
});
