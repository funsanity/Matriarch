import { expect, test } from 'bun:test';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { screen, setupDom } from '../../../shared/test/dom';
import { App } from '../../web/app';
import { memory, stubApi, typeInto, type Opts } from './stub';

setupDom();

const agent = { id: 'A1', name: 'admin-bot', kind: 'agent', ownerId: 'U1', isAdmin: false, disabled: false, gitEmails: [], isDefaultAgent: true, usingDefaultPassword: false };
const human = { id: 'U1', name: 'admin', kind: 'human', ownerId: null, isAdmin: true, disabled: false, gitEmails: ['admin@x.com'], isDefaultAgent: false, usingDefaultPassword: false };

function renderAt(path: string, extra: Record<string, unknown> = {}, opts: Opts = {}) {
  window.history.replaceState(null, '', path);
  const stub = stubApi(opts, extra);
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

// ── 二期：复审中心与健康分（Task 14） ──

const runSummary = { reviewed: 12, suggestions: { merge: 2, delete: 1 }, applied: 0, dropped: 0, netReduction: 3, potentialReduction: 3, modelCalls: 2 };
const run = { id: 'R1', kind: 'manual', scope: { projectId: 'P1', healthBelow: 60 }, status: 'done', estimate: 2, summary: runSummary, startedBy: 'U1', startedAt: '2026-11-28T03:00:00Z', finishedAt: '2026-11-28T03:01:00Z', error: null };
const proposalBase = { runId: 'R1', projectId: 'P1', content: null, status: 'proposed', auditId: null, baseVersions: {}, createdAt: '2026-11-28T03:01:00Z', decidedBy: null, decidedAt: null };
const proposals = [
  { ...proposalBase, id: 'PR1', kind: 'merge', memoryIds: ['M1', 'M2'], reason: '两条讲同一件事', mustConfirm: true, mustReason: '热门记忆（点赞 ≥ 3）', memories: [{ id: 'M1', title: 'TopBar 刷新闪烁', status: 'active', version: 1 }, { id: 'M2', title: 'TopBar 闪烁（旧）', status: 'active', version: 2 }] },
  { ...proposalBase, id: 'PR2', kind: 'delete', memoryIds: ['M3'], reason: '依赖已移除，不再适用', mustConfirm: false, mustReason: null, memories: [{ id: 'M3', title: '旧 SDK 初始化', status: 'active', version: 1 }] },
];

test('复审中心：选健康分 < 60 显示预计调用次数，点开始调用 POST /reviews；运行列表显示净减少', async () => {
  const { bodyOf } = renderAt('/reviews', {
    'GET /reviews/estimate': (_b: unknown, p: string) => (p.includes('healthBelow=60') ? { count: 12, modelCalls: 3 } : { count: 40, modelCalls: 8 }),
    'GET /reviews': { runs: [run] },
    'GET /proposals': { proposals: [] },
    'POST /reviews': { run: { ...run, id: 'R2', status: 'running' } },
  });
  fireEvent.click(await screen().findByRole('button', { name: '低于 60' }));
  expect(await screen().findByText('预计复审 12 条，模型调用 3 次')).toBeTruthy();
  fireEvent.click(screen().getByRole('button', { name: '开始复审' }));
  await waitFor(() => expect(bodyOf('POST /reviews')).toEqual({ scope: { projectId: 'P1', healthBelow: 60 } }));
  expect((await screen().findAllByText(/净减少 3 条/)).length).toBeGreaterThan(0);
});

test('复审中心：建议确认 / 拒绝调用对应接口；mustReason 以醒目标签显示；过时建议提示', async () => {
  const { calls } = renderAt('/reviews', {
    'GET /reviews/estimate': { count: 0, modelCalls: 0 },
    'GET /reviews': { runs: [run] },
    'GET /proposals': { proposals },
    'POST /proposals/PR1/apply': { proposal: { ...proposals[0], status: 'applied' } },
    'POST /proposals/PR2/reject': () => { throw Object.assign(new Error('建议已过时'), { status: 409, code: 'STALE' }); },
  });
  const must = await screen().findByText('必须人工确认：热门记忆（点赞 ≥ 3）');
  expect(must.className).toContain('mx-tone-danger');
  expect(screen().getByText('两条讲同一件事')).toBeTruthy();
  fireEvent.click(screen().getAllByRole('button', { name: '确认执行' })[0]!);
  await waitFor(() => expect(calls).toContain('POST /proposals/PR1/apply'));
  fireEvent.click(screen().getAllByRole('button', { name: '拒绝' })[1]!);
  await waitFor(() => expect(calls).toContain('POST /proposals/PR2/reject'));
  expect((await screen().findAllByText(/已过时/)).length).toBeGreaterThan(0);
});

const fullSettings = {
  executionMode: 'confirm', recall: { perInjectMax: 3, perSessionMax: 12, getMemoryPerSession: 8, bodyMaxChars: 4000 }, ciFallback: {}, captureDailyLimit: 20,
  readLogRetentionDays: 90, pollSeconds: 30, aiPaused: false, aiLimits: { perRun: 50, perDay: 200 },
  health: { weights: { review: 0.4, usage: 0.3, evidence: 0.15, freshness: 0.15 }, deleteBelow: 30, reviewBelow: 60, readHalfLifeDays: 30, staleDays: 180 },
  reviewSchedule: { enabled: false, hour: 3, dailyQuota: 30, projectIds: [] },
  spotCheck: { rates: { 'review-pass': 0.1, 'auto-activate': 0.1, update: 0.2, expire: 0.2, merge: 0.3, delete: 0.5, promote: 0.5, relearn: 1 }, nearThreshold: 3, popular: 3, flips: 2, pauseRate: 0.3, minDecided: 5, windowDays: 30 },
  aiRolePaused: { reviewer: false, 'type-policy': false, curator: false },
  brief: { enabled: true, weekday: 1, hour: 9 },
};

test('设置页：修改删除阈值后 PATCH 只含该字段；分组显示健康分、复审计划、抽查、简报', async () => {
  const { bodyOf } = renderAt('/settings', { 'GET /settings': { settings: fullSettings } });
  for (const label of ['健康分', '复审计划', '抽查与护栏', '每周简报']) expect(await screen().findByText(label)).toBeTruthy();
  typeInto(screen().getByLabelText('删除阈值'), '25');
  fireEvent.click(screen().getByRole('button', { name: '保存设置' }));
  await waitFor(() => expect(bodyOf('PATCH /settings')).toEqual({ health: { deleteBelow: 25 } }));
});

test('记忆页：显示健康分并可按健康分排序；详情"复审记录"显示整理评价与建议历史', async () => {
  const { calls } = renderAt('/memories?id=M1', {
    'GET /memories': { memories: [{ ...memory, health: 42, healthParts: { review: 40, usage: 30, evidence: 100, freshness: 50 }, reviewedAt: '2026-11-27T03:00:00Z' }], total: 1 },
    'GET /memories/M1': { memory: { ...memory, health: 42, reviewedAt: '2026-11-27T03:00:00Z' }, thread: [], likes: { total: 2, inherited: 0, likers: [] }, feedback: { useful: 3, useless: 0, wrong: 0 }, favorite: false,
      curatorVerdict: { health: 45, purpose: '解释闪烁原因', stillValid: true, notes: '与 M2 重复，建议合并', kinds: ['merge'], at: '2026-11-27T03:00:00Z' } },
    'GET /proposals': { proposals: [{ ...proposals[0], status: 'rejected', decidedAt: '2026-11-27T05:00:00Z' }] },
  });
  expect((await screen().findAllByText('健康 42')).length).toBeGreaterThan(0);
  fireEvent.click(screen().getByRole('button', { name: '健康分从低到高' }));
  await waitFor(() => expect(calls.some((c) => c.startsWith('GET /memories?') && c.includes('sort=health'))).toBe(true));
  fireEvent.click(await screen().findByRole('tab', { name: '复审记录' }));
  expect(await screen().findByText('与 M2 重复，建议合并')).toBeTruthy();
  expect(await screen().findByText('两条讲同一件事')).toBeTruthy();
  expect(calls.some((c) => c.startsWith('GET /proposals?') && c.includes('memory=M1'))).toBe(true);
});

// ── 二期：抽查卡片与 AI 状态（Task 15） ──

const snap = (title: string, version: number) => ({ title, summary: '重复订阅导致闪烁', body: memory.body, triggers: memory.triggers, version });
const cardMem = { id: 'M1', projectId: 'P1', title: 'TopBar 刷新闪烁', summary: '重复订阅导致闪烁', status: 'active', evidence: [{ path: 'src/TopBar.ts', lines: '10-20' }], review: { score: 91, comments: '', model: 'fake' }, verification: '切换 50 次无闪烁' };
const spotChecks = [
  { id: 'S1', auditId: 'A1', role: 'curator', action: 'merge', memoryIds: ['M1', 'M2'], reason: '两条讲同一件事', must: '热门记忆被合并', before: { version: 1 }, after: { target: { id: 'M1', version: 2 } }, status: 'pending', createdAt: '2026-11-28T03:00:00Z', decidedBy: null, decidedAt: null,
    memories: [cardMem], diff: { before: snap('TopBar 闪烁', 1), after: snap('TopBar 刷新闪烁（合并）', 2) } },
  { id: 'S2', auditId: 'A2', role: 'reviewer', action: 'review-pass', memoryIds: ['M3'], reason: '分数 86 接近门槛', must: null, before: { status: 'pending' }, after: { status: 'active', score: 86, threshold: 85 }, status: 'pending', createdAt: '2026-11-28T04:00:00Z', decidedBy: null, decidedAt: null,
    memories: [{ ...cardMem, id: 'M3', title: '旧 SDK 初始化' }], diff: null },
];

test('抽查卡片：一屏显示决定、理由、前后对比、证据；按 N 推翻后自动下一张，按 Y 确认', async () => {
  const { calls } = renderAt('/spot-checks', { 'GET /spot-checks': { spotChecks } });
  expect(await screen().findByText('两条讲同一件事')).toBeTruthy();
  expect(screen().getByText('整理 AI：合并')).toBeTruthy();
  expect(screen().getByText('必抽：热门记忆被合并').className).toContain('mx-tone-danger');
  expect(screen().getByText('TopBar 闪烁')).toBeTruthy();
  expect(screen().getByText('TopBar 刷新闪烁（合并）')).toBeTruthy();
  expect(screen().getByText('src/TopBar.ts:10-20')).toBeTruthy();
  expect(screen().getByText('切换 50 次无闪烁')).toBeTruthy();
  fireEvent.keyDown(window, { key: 'n' });
  await waitFor(() => expect(calls).toContain('POST /spot-checks/S1/overturn'));
  expect(await screen().findByText('分数 86 接近门槛')).toBeTruthy();
  expect(screen().getByText('审查 AI：审查通过')).toBeTruthy();
  fireEvent.keyDown(window, { key: 'Y' });
  await waitFor(() => expect(calls).toContain('POST /spot-checks/S2/confirm'));
  expect(await screen().findByText('抽查都处理完了')).toBeTruthy();
  expect(calls).not.toContain('POST /spot-checks/S1/confirm');
});

test('首页显示整理 AI 已暂停与恢复按钮，点后调用 /ai/roles/curator/unpause；Agent 看不到按钮', async () => {
  const settings = { aiPaused: false, pollSeconds: 30, aiRolePaused: { reviewer: false, 'type-policy': false, curator: true } };
  const { calls } = renderAt('/', {
    'GET /settings': { settings },
    'GET /spot-checks': { spotChecks },
    'POST /ai/roles/curator/unpause': { aiRolePaused: { ...settings.aiRolePaused, curator: false } },
  });
  expect(await screen().findByText('整理 AI 已被暂停')).toBeTruthy();
  expect(await screen().findByText('2 张抽查待处理')).toBeTruthy();
  fireEvent.click(screen().getByRole('button', { name: '恢复整理 AI' }));
  await waitFor(() => expect(calls).toContain('POST /ai/roles/curator/unpause'));
  expect(await screen().findByText('整理 AI 正常')).toBeTruthy();
  const { cleanup } = await import('@testing-library/react');
  cleanup();
  renderAt('/', { 'GET /settings': { settings } }, { kind: 'agent' });
  expect(await screen().findByText('整理 AI 已被暂停')).toBeTruthy();
  expect(screen().queryByRole('button', { name: '恢复整理 AI' })).toBeNull();
});
