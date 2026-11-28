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

// ── 二期：版本回滚、问题线时间线、简报、对整理 AI 说（Task 16） ──

const ver = (version: number, at: string) => ({ version, actor: { kind: 'human', memberId: 'U1', name: 'admin' }, createdAt: at });
const detail = (o: Record<string, unknown> = {}) => ({ memory: { ...memory, version: 3 }, thread: [], likes: { total: 2, inherited: 0, likers: [] }, feedback: { useful: 0, useless: 0, wrong: 0 }, favorite: false, ...o });

test('版本对比显示字段差异；回滚调用 POST /memories/:id/rollback {version}', async () => {
  const { bodyOf } = renderAt('/memories?id=M1', {
    'GET /memories/M1': detail(),
    'GET /memories/M1/versions': { versions: [ver(3, '2026-11-28T03:00:00Z'), ver(2, '2026-11-20T03:00:00Z'), ver(1, '2026-11-01T03:00:00Z')] },
    'GET /memories/M1/versions/1': { version: 1, snapshot: { ...memory, version: 1, summary: '最早的摘要', title: memory.title } },
    'GET /memories/M1/versions/2': { version: 2, snapshot: { ...memory, version: 2, summary: '第二版摘要' } },
    'GET /memories/M1/versions/3': { version: 3, snapshot: { ...memory, version: 3 } },
    'POST /memories/M1/rollback': { memory: { ...memory, version: 4 }, auditId: 'AU1' },
  });
  fireEvent.click(await screen().findByRole('tab', { name: /版本历史/ }));
  fireEvent.change(await screen().findByLabelText('对比版本 A'), { target: { value: '1' } });
  expect(await screen().findByText('最早的摘要')).toBeTruthy();
  expect(screen().getAllByText('摘要').length).toBeGreaterThan(0);
  expect(screen().queryByText('试错过程')).toBeNull(); // 只列出有差异的字段
  const rollback = screen().getAllByRole('button', { name: '回滚到此版本' });
  expect(rollback.length).toBe(2); // 当前版本没有回滚按钮
  fireEvent.click(rollback[1]!);
  fireEvent.click(await screen().findByRole('button', { name: /确认回滚到此版本/ }));
  await waitFor(() => expect(bodyOf('POST /memories/M1/rollback')).toEqual({ version: 1 }));
});

test('问题线时间线按时间排列，显示每次经历的点赞与整条线累计', async () => {
  renderAt('/memories?id=M1', {
    'GET /memories/M1': detail({
      thread: [
        { id: 'M1', title: memory.title, createdAt: '2026-11-28T00:00:00Z', status: 'active', likes: 2 },
        { id: 'M0', title: '第一次遇到闪烁', createdAt: '2026-10-01T00:00:00Z', status: 'merged', likes: 1 },
        { id: 'M9', title: '第二次：换了组件仍闪', createdAt: '2026-11-01T00:00:00Z', status: 'active', likes: 0 },
      ],
      threadLikes: 3,
    }),
  });
  fireEvent.click(await screen().findByRole('tab', { name: /问题线/ }));
  expect(await screen().findByText('整条线累计 3 个赞')).toBeTruthy();
  const titles = [...document.querySelectorAll('.mx-thread .mx-timeline-body p')].map((x) => x.textContent);
  expect(titles).toEqual(['第一次遇到闪烁', '第二次：换了组件仍闪', memory.title]);
  expect(screen().getByText('▲ 1')).toBeTruthy();
  expect(screen().getAllByText('▲ 2').length).toBeGreaterThan(0);
});

test('简报：列表显示各周，默认显示最新一期，点开旧一期加载详情', async () => {
  const stats = { avoided: 7, missed: 1, created: 4, netChange: -2 };
  const { calls } = renderAt('/briefs', {
    'GET /briefs': { briefs: [
      { id: 'B2', week: '2026-W48', stats, text: '本周避坑 7 次，净减少 2 条。', createdAt: '2026-11-30T01:00:00Z' },
      { id: 'B1', week: '2026-W47', stats, text: '上周避坑 3 次。', createdAt: '2026-11-23T01:00:00Z' },
    ] },
    'GET /briefs/B1': { brief: { id: 'B1', week: '2026-W47', stats: { ...stats, avoided: 3 }, text: '上周避坑 3 次。', createdAt: '2026-11-23T01:00:00Z' } },
    'GET /briefs/B2': { brief: { id: 'B2', week: '2026-W48', stats, text: '本周避坑 7 次，净减少 2 条。完整正文在这里', createdAt: '2026-11-30T01:00:00Z' } },
  });
  // 列表里的正文是截断的摘要；默认打开最新一期时加载完整正文
  expect(await screen().findByText('本周避坑 7 次，净减少 2 条。完整正文在这里')).toBeTruthy();
  fireEvent.click(screen().getByRole('button', { name: /2026-W47/ }));
  expect(await screen().findByText('上周避坑 3 次。')).toBeTruthy();
  expect(calls).toContain('GET /briefs/B1');
});

test('对整理 AI 说：输入后显示预览建议列表，确认 / 取消调用对应接口', async () => {
  const preview = (id: string) => ({
    command: { id, projectId: 'P1', text: '合并超时重试', status: 'preview', proposalIds: ['PR1'], reply: '找到 2 条讲超时重试的记忆，建议合并', createdBy: 'U1', createdAt: '2026-11-28T03:00:00Z', decidedAt: null },
    proposals: [proposals[0]], reply: '找到 2 条讲超时重试的记忆，建议合并',
  });
  let n = 0;
  const { calls, bodyOf } = renderAt('/curator', {
    'POST /curator/commands': () => preview(`C${++n}`),
    'POST /curator/commands/C1/confirm': { command: { ...preview('C1').command, status: 'confirmed' }, proposals: [{ ...proposals[0], status: 'applied' }] },
    'POST /curator/commands/C2/cancel': { command: { ...preview('C2').command, status: 'cancelled' } },
  });
  typeInto(await screen().findByLabelText('对整理 AI 说'), '把 game 里讲超时重试的几条合并');
  fireEvent.click(screen().getByRole('button', { name: '发送' }));
  await waitFor(() => expect(bodyOf('POST /curator/commands')).toEqual({ text: '把 game 里讲超时重试的几条合并', projectId: 'P1' }));
  expect(await screen().findByText('找到 2 条讲超时重试的记忆，建议合并')).toBeTruthy();
  expect(screen().getByText('两条讲同一件事')).toBeTruthy();
  fireEvent.click(screen().getByRole('button', { name: '确认执行' }));
  await waitFor(() => expect(calls).toContain('POST /curator/commands/C1/confirm'));
  expect((await screen().findAllByText('已执行')).length).toBeGreaterThan(0);
  typeInto(screen().getByLabelText('对整理 AI 说'), '再合并一次');
  fireEvent.click(screen().getByRole('button', { name: '发送' }));
  await waitFor(() => expect(calls.filter((c) => c === 'POST /curator/commands').length).toBe(2));
  fireEvent.click(await screen().findByRole('button', { name: '取消' }));
  await waitFor(() => expect(calls).toContain('POST /curator/commands/C2/cancel'));
  expect(await screen().findByText('已取消')).toBeTruthy();
});

test('对整理 AI 说：确认时执行失败 → 状态显示失败并展示原因', async () => {
  const cmd = { id: 'C9', projectId: 'P1', text: '合并', status: 'preview', proposalIds: ['PR1'], reply: '建议合并', createdBy: 'U1', createdAt: '2026-11-28T03:00:00Z', decidedAt: null };
  renderAt('/curator', {
    'POST /curator/commands': { command: cmd, proposals: [proposals[0]], reply: '建议合并' },
    'POST /curator/commands/C9/confirm': { command: { ...cmd, status: 'failed' }, proposals: [], error: '记忆在预览后已被修改' },
  });
  typeInto(await screen().findByLabelText('对整理 AI 说'), '合并');
  fireEvent.click(screen().getByRole('button', { name: '发送' }));
  fireEvent.click(await screen().findByRole('button', { name: '确认执行' }));
  expect(await screen().findByText('记忆在预览后已被修改')).toBeTruthy();
});

test('简报：从通知深链 /briefs/<id> 打开 → 直接显示该期完整正文', async () => {
  const stats = { avoided: 1, missed: 0, created: 1, netChange: 0 };
  const { calls } = renderAt('/briefs/B1', {
    'GET /briefs': { briefs: [
      { id: 'B2', week: '2026-W48', stats, text: '新一期', createdAt: '2026-11-30T01:00:00Z' },
      { id: 'B1', week: '2026-W47', stats, text: '旧一期摘要…', createdAt: '2026-11-23T01:00:00Z' },
    ] },
    'GET /briefs/B1': { brief: { id: 'B1', week: '2026-W47', stats, text: '旧一期完整正文', createdAt: '2026-11-23T01:00:00Z' } },
    'GET /briefs/B2': { brief: { id: 'B2', week: '2026-W48', stats, text: '新一期', createdAt: '2026-11-30T01:00:00Z' } },
  });
  expect(await screen().findByText('旧一期完整正文')).toBeTruthy();
  expect(calls).not.toContain('GET /briefs/B2');
});
