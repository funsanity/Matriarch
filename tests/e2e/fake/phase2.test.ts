/**
 * 二期端到端（设计 §17 二期场景）：编译后的 output/matriarch-server 与 output/matriarch + fake 模型脚本
 * （生成 e2e-gen-p2、审查 e2e-rev、整理 e2e-curator）。
 * 服务端以 MATRIARCH_EMBED=fake（内置同义词假向量器，仅 fake 模型下允许）与
 * MATRIARCH_MAINTENANCE_INTERVAL_MS=1000（维护任务每秒跑一次；到点仍按设置里的时间）启动。
 * 测试按顺序共享状态（同一个服务端、同一组仓库）。
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { http, McpClient, startE2E, type E2E } from './setup';

setDefaultTimeout(60_000);

let e: E2E;
let homeBefore: string[] = [];
type Http = ReturnType<typeof http>;
let admin: Http;
let alice: Http;
let abot: Http;
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
const mem: Record<string, string> = {};

const envA = () => ({ MATRIARCH_HOME: e.dirs.homeA });
const envB = () => ({ MATRIARCH_HOME: e.dirs.homeB });

function git(cwd: string, ...args: string[]): string {
  if (!cwd.startsWith(e.dirs.root)) throw new Error(`git 只允许在 ${e.dirs.root} 下运行`);
  const p = Bun.spawnSync(['git', ...args], { cwd, env: { PATH: process.env.PATH ?? '', HOME: e.dirs.home, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: e.dirs.root, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.com', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.com' } });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

function write(repo: string, path: string, text: string): void {
  mkdirSync(join(repo, path, '..'), { recursive: true });
  writeFileSync(join(repo, path), text);
}

async function ok(r: { code: number; stdout: string; stderr: string }) {
  if (r.code !== 0) throw new Error(`exit ${r.code}\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

async function mcp(env: Record<string, string>, cwd: string): Promise<McpClient> {
  const c = new McpClient(e.spawn(['mcp'], { ...env, MATRIARCH_TOOL: 'claude-code' }, cwd));
  await c.init();
  return c;
}

async function hook(env: Record<string, string>, event: string, input: Record<string, unknown>): Promise<string> {
  const r = await e.run(['hook', 'claude', event], env, { cwd: String(input.cwd), stdin: JSON.stringify({ hook_event_name: event, ...input }) });
  expect(r.code).toBe(0);
  return r.stdout;
}

const injected = (out: string): string => (out.trim() ? String(JSON.parse(out).hookSpecificOutput?.additionalContext ?? '') : '');

/** 轮询直到 fn 返回真值（服务端的异步处理：触发复审、维护任务、向量索引）。 */
async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 20_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`等待超时：${what}`);
    await Bun.sleep(200);
  }
}

const diffFor = (file: string) => `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+export const fixed = true;\n`;

/** A-bot 经 POST /capture 提交一条（fake 生成脚本按标记返回内容；"自动生效"类型直接生效）。 */
async function seed(marker: string, file: string, extra = ''): Promise<string> {
  const r = await abot.post('/capture', { projectId: ids.game, source: { kind: 'agent', ref: '' }, tool: 'claude-code', diff: diffFor(file), agentSummary: `${marker} 已修复并验证。${extra}` });
  if (r.status !== 200 || r.body.kind !== 'active') throw new Error(`seed ${marker}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.memoryId;
}

const memory = async (id: string) => (await admin.get(`/memories/${id}`)).body.memory;
const runs = async () => (await admin.get('/reviews?limit=200')).body.runs as any[];
const proposalsFor = async (id: string) => (await admin.get(`/proposals?project=${ids.game}&memory=${id}`)).body.proposals as any[];
const notifications = async (h: Http) => (await h.get(`/sync?project=${ids.game}`)).body.notifications as any[];

/** 等某条记忆的触发型复审跑完。 */
const triggerDone = (id: string, relearn = false) => waitFor(`记忆 ${id} 的触发复审`, async () =>
  (await runs()).find((r) => r.kind === 'trigger' && r.scope.ids?.includes(id) && !!r.scope.relearn === relearn && (r.status === 'done' || r.status === 'failed')));

beforeAll(async () => {
  e = await startE2E({ serverEnv: { MATRIARCH_EMBED: 'fake', MATRIARCH_MAINTENANCE_INTERVAL_MS: '1000' } });
  homeBefore = e.homeSnapshot();
});

afterAll(async () => {
  await e?.stop();
});

test('准备：项目、成员与角色；fake 生成 / 审查 / 整理模型；执行模式直接执行；整理 AI 的决定全部进抽查', async () => {
  const login = await http(e.server).post('/auth/login', { name: 'admin', password: '7410' });
  expect(login.status).toBe(200);
  tokens.admin = login.body.token;
  ids.admin = login.body.member.id;
  admin = http(e.server, tokens.admin);

  ids.game = (await admin.post('/projects', { code: 'game', name: '游戏' })).body.project.id;
  for (const name of ['alice', 'bob']) expect((await admin.post('/members', { name, kind: 'human', password: `pw-${name}` })).status).toBe(200);
  const members = (await admin.get('/members')).body.members as any[];
  ids.A = members.find((x) => x.name === 'alice').id;
  ids.B = members.find((x) => x.name === 'bob').id;
  ids.Abot = members.find((x) => x.ownerId === ids.A).id;
  ids.Bbot = members.find((x) => x.ownerId === ids.B).id;
  const roles = [
    { memberId: ids.A, role: 'maintainer' }, { memberId: ids.Abot, role: 'member' },
    { memberId: ids.B, role: 'member' }, { memberId: ids.Bbot, role: 'member' },
  ];
  const existing = (await admin.get(`/projects/${ids.game}/roles`)).body.roles.map((r: any) => ({ memberId: r.memberId, role: r.role }));
  expect((await admin.put(`/projects/${ids.game}/roles`, { roles: [...existing.filter((r: any) => !roles.some((x) => x.memberId === r.memberId)), ...roles] })).status).toBe(200);
  for (const [k, id] of [['Abot', ids.Abot], ['Bbot', ids.Bbot]] as const) tokens[k] = (await admin.post(`/members/${id}/tokens`, { label: 'e2e' })).body.token;
  for (const [k, name] of [['A', 'alice'], ['B', 'bob']] as const) tokens[k] = (await http(e.server).post('/auth/login', { name, password: `pw-${name}` })).body.token;
  alice = http(e.server, tokens.A);
  abot = http(e.server, tokens.Abot);

  expect((await admin.post('/types', { name: '自动生效', approval: 'auto', threshold: 85 })).status).toBe(200);
  expect((await admin.put('/models', {
    generator: { kind: 'fake', script: 'e2e-gen-p2' }, reviewer: { kind: 'fake', script: 'e2e-rev' }, curator: { kind: 'fake', script: 'e2e-curator' },
  })).status).toBe(200);
  const patched = await admin.patch('/settings', {
    captureDailyLimit: 100,
    executionMode: 'direct',
    // 审查 / 自动生效不抽（避免随机卡片）；整理 AI 的每个决定都抽，便于确定性地验证推翻与护栏
    spotCheck: { rates: { 'review-pass': 0, 'auto-activate': 0, update: 1, expire: 1, merge: 1, delete: 1, promote: 1, relearn: 1 } },
  });
  expect(patched.status).toBe(200);
  expect(patched.body.settings.executionMode).toBe('direct');
});

test('准备：被测仓库；A、B 各自绑定 Agent 档案', async () => {
  const r = e.dirs.repo;
  git(r, 'init', '-q', '-b', 'main');
  write(r, 'package.json', JSON.stringify({ name: 'shop', dependencies: { 'left-pad': '1.3.0' } }, null, 2));
  write(r, 'src/shop/i18n.ts', 'export const t = (k: string) => k;\n');
  write(r, 'locales/zh.json', '{}\n');
  write(r, '.gitignore', 'node_modules\n.matriarch.json\n');
  git(r, 'add', '-A');
  git(r, 'commit', '-qm', 'init');
  await ok(await e.run(['profile', 'add', '--name', 'bot', '--token', tokens.Abot!, '--server', e.server], envA()));
  await ok(await e.run(['profile', 'add', '--name', 'bot', '--token', tokens.Bbot!, '--server', e.server], envB()));
  await ok(await e.run(['bind', '--project', 'game', '--profile', 'bot'], envA()));
  git(e.dirs.root, 'clone', '-q', r, e.dirs.repoB);
  await ok(await e.run(['bind', '--project', 'game', '--profile', 'bot'], envB(), { cwd: e.dirs.repoB }));
  // B 第一次同步：建立依赖快照（left-pad 1.3.0），之后的升级才会被检测到
  await ok(await e.run(['sync'], envB(), { cwd: e.dirs.repoB }));
});

test('场景 1a 定时复审：到点（设置里的小时 = 当前小时）由维护任务触发，直接执行删除重复条目，报告净减少 1 条', async () => {
  mem.S1 = await seed('P2-SCHED-1', 'src/offline.ts');
  mem.S2 = await seed('P2-SCHED-2', 'src/offline-icon.ts');
  expect((await runs()).some((r) => r.kind === 'scheduled')).toBe(false);
  expect((await admin.patch('/settings', { reviewSchedule: { enabled: true, hour: new Date().getHours(), dailyQuota: 30 } })).status).toBe(200);
  const run = await waitFor('定时复审', async () => (await runs()).find((r) => r.kind === 'scheduled' && r.status !== 'running'));
  expect(run).toMatchObject({ status: 'done', error: null });
  expect(run.scope.reason).toBe('定时复审');
  expect(run.summary).toMatchObject({ reviewed: 2, applied: 1, netReduction: 1, modelCalls: 1, dropped: 0 });
  expect(run.summary.suggestions).toEqual({ delete: 1 });
  expect((await memory(mem.S2!)).status).toBe('recycled');
  expect((await memory(mem.S1!)).status).toBe('active');
  expect((await memory(mem.S1!)).reviewedAt).toBeTruthy();
  // 今天已跑过：不会重复跑
  await Bun.sleep(1500);
  expect((await runs()).filter((r) => r.kind === 'scheduled')).toHaveLength(1);
  expect((await admin.patch('/settings', { reviewSchedule: { enabled: false } })).status).toBe(200);
});

test('场景 1b + 2 手动复审：先显示预计调用次数，直接执行模式下合并一次，报告净减少 1 条', async () => {
  mem.R1 = await seed('P2-MERGE-DIRECT-1', 'src/hotupdate.ts');
  mem.R2 = await seed('P2-MERGE-DIRECT-2', 'src/hotupdate-manifest.ts');
  const est = await alice.get(`/reviews/estimate?ids=${mem.R1},${mem.R2}`);
  expect(est.body).toEqual({ count: 2, modelCalls: 1 });
  const r = await alice.post('/reviews?wait=1', { scope: { ids: [mem.R1, mem.R2] } });
  expect(r.status).toBe(200);
  expect(r.body.run).toMatchObject({ kind: 'manual', status: 'done', startedBy: ids.A });
  expect(r.body.run.summary).toMatchObject({ reviewed: 2, applied: 1, netReduction: 1, potentialReduction: 1 });
  const r2 = await memory(mem.R2!);
  expect(r2.status).toBe('merged');
  expect(r2.mergedInto).toBe(mem.R1);
  const detail = (await alice.get(`/reviews/${r.body.run.id}`)).body;
  expect(detail.proposals).toHaveLength(1);
  expect(detail.proposals[0]).toMatchObject({ kind: 'merge', status: 'applied', memoryIds: [mem.R1, mem.R2] });
});

test('场景 2 合并先确认：确认模式下复审只产生待确认建议与事件，维护者确认后执行', async () => {
  expect((await admin.patch('/settings', { executionMode: 'confirm' })).status).toBe(200);
  mem.C1 = await seed('P2-MERGE-CONFIRM-1', 'src/ws.ts');
  mem.C2 = await seed('P2-MERGE-CONFIRM-2', 'src/ws-reconnect.ts');
  const r = await alice.post('/reviews?wait=1', { scope: { ids: [mem.C1, mem.C2] } });
  expect(r.body.run.summary).toMatchObject({ applied: 0, netReduction: 0, potentialReduction: 1 });
  const [p] = (await alice.get(`/reviews/${r.body.run.id}`)).body.proposals;
  expect(p).toMatchObject({ kind: 'merge', status: 'proposed', mustConfirm: false });
  expect((await memory(mem.C2!)).status).toBe('active');
  const events = (await admin.get(`/events?project=${ids.game}&type=review-suggestion`)).body.events as any[];
  expect(events.some((x) => x.memoryId === mem.C1 && x.payload.proposalId === p.id && x.status === 'open')).toBe(true);
  // 普通成员不能确认
  expect((await http(e.server, tokens.B).post(`/proposals/${p.id}/apply`)).status).toBe(403);
  const applied = await alice.post(`/proposals/${p.id}/apply`);
  expect(applied.status).toBe(200);
  expect(applied.body.proposal).toMatchObject({ status: 'applied', decidedBy: ids.A });
  expect((await memory(mem.C2!))).toMatchObject({ status: 'merged', mergedInto: mem.C1 });
  const after = (await admin.get(`/events?project=${ids.game}&type=review-suggestion&open=all`)).body.events as any[];
  expect(after.find((x) => x.payload?.proposalId === p.id)?.status).toBe('resolved');
});

test('场景 2 升级为团队标准：一律先确认；人类确认后原条目并入新标准，点赞被继承', async () => {
  mem.P1 = await seed('P2-PROMOTE-1', 'src/order-money.ts');
  mem.P2 = await seed('P2-PROMOTE-2', 'src/refund-money.ts');
  const bob = http(e.server, tokens.B);
  expect((await bob.post(`/memories/${mem.P1}/like`)).status).toBe(200);
  expect((await bob.post(`/memories/${mem.P2}/like`)).status).toBe(200);
  expect((await admin.post(`/memories/${mem.P2}/like`)).status).toBe(200);
  expect((await admin.patch('/settings', { executionMode: 'direct' })).status).toBe(200);
  const r = await admin.post('/reviews?wait=1', { scope: { ids: [mem.P1, mem.P2] } });
  // 即使是直接执行模式，升级也必须先确认
  expect(r.body.run.summary).toMatchObject({ applied: 0, suggestions: { promote: 1 } });
  const [p] = (await admin.get(`/reviews/${r.body.run.id}`)).body.proposals;
  expect(p).toMatchObject({ kind: 'promote', status: 'proposed', mustConfirm: true });
  expect(p.mustReason).toContain('升级为团队标准');
  expect((await admin.post(`/proposals/${p.id}/apply`)).body.proposal.status).toBe('applied');

  const p1 = await memory(mem.P1!);
  expect(p1.status).toBe('merged');
  mem.std = p1.mergedInto;
  expect((await memory(mem.P2!)).mergedInto).toBe(mem.std);
  const std = (await admin.get(`/memories/${mem.std}`)).body;
  expect(std.memory).toMatchObject({ title: '金额一律用整数分计算', status: 'active' });
  const types = (await admin.get('/types')).body.types as any[];
  expect(types.find((t) => t.id === std.memory.typeId).name).toBe('团队标准');
  // 点赞继承：bob（两条都赞，只算一次）+ admin
  expect(std.likes).toMatchObject({ total: 2 });
  expect(std.likes.likers.map((l: any) => l.id).sort()).toEqual([ids.B, ids.admin].sort());
  // 来源作者收到"升级为标准"通知；员工端同步后召回索引里来源被移除、新标准加入
  expect((await notifications(abot)).some((n) => n.kind === 'promoted' && n.payload.memoryId === mem.std)).toBe(true);
  await ok(await e.run(['sync'], envA()));
  expect(await ok(await e.run(['inbox'], envA()))).toContain('promoted');
  const out = injected(await hook(envA(), 'UserPromptSubmit', { session_id: 'p2-promote', cwd: e.dirs.repo, prompt: '退款金额 要怎么算' }));
  expect(out).toContain('金额一律用整数分计算');
  expect(out).not.toContain('退款金额用整数分计算');
});

test('场景 3 "错误"反馈触发复审：B-bot 经 MCP 反馈错误 → 立即排队复审 → 整理 AI 更新内容', async () => {
  mem.W1 = await seed('P2-WRONG', 'src/upload.ts');
  const b = await mcp(envB(), e.dirs.repoB);
  const fb = await b.call('feedback_memory', { id: mem.W1!, value: 'wrong', reason: '网关上限已经改成 5MB 了' });
  expect(fb.isError).toBe(false);
  b.close();
  const run = await triggerDone(mem.W1!);
  expect(run.status).toBe('done');
  expect(run.scope.reason).toContain('收到"错误"反馈：网关上限已经改成 5MB 了');
  expect(run.summary).toMatchObject({ reviewed: 1, applied: 1, suggestions: { update: 1 } });
  const w = await memory(mem.W1!);
  expect(w.title).toBe('图片上传大小上限 5MB');
  expect(w.version).toBe(2);
  expect(w.body.verification).toBe('上传 10 张 8MB 原图全部成功');
});

test('场景 5 漏召回自学习：动手前没召回、报错后才想起 → 上报 → 整理 AI 改写线索 → 同样的任务开头就被召回', async () => {
  mem.L1 = await seed('P2-MISSED', 'locales/zh.json', '\nError: E_I18N_KEY_MISSING: shop.title');
  expect((await memory(mem.L1!)).triggers.errorSignatures).toEqual(['E_I18N_KEY_MISSING']);
  const cwd = e.dirs.repoB;
  git(cwd, 'pull', '-q');
  await ok(await e.run(['sync'], envB(), { cwd }));
  const prompt = '给商店页面加上繁体中文翻译';
  expect(injected(await hook(envB(), 'UserPromptSubmit', { session_id: 'p2-miss-1', cwd, prompt }))).not.toContain('多语言包缺键导致启动崩溃');
  expect(injected(await hook(envB(), 'PreToolUse', { session_id: 'p2-miss-1', cwd, tool_name: 'Edit', tool_input: { file_path: join(cwd, 'src/shop/i18n.ts'), old_string: 'a', new_string: 'b' } }))).toBe('');
  const err = await hook(envB(), 'PostToolUseFailure', { session_id: 'p2-miss-1', cwd, tool_name: 'Bash', tool_input: { command: 'bun run start' }, error: 'Exit code 1\nError: E_I18N_KEY_MISSING: shop.title' });
  expect(injected(err)).toContain('多语言包缺键导致启动崩溃');
  await hook(envB(), 'PostToolUse', { session_id: 'p2-miss-1', cwd, tool_name: 'Bash', tool_input: { command: 'bun run start' }, tool_response: { stdout: 'started', exit_code: 0 } });
  await hook(envB(), 'Stop', { session_id: 'p2-miss-1', cwd, stop_hook_active: false });
  await ok(await e.run(['sync'], envB(), { cwd }));

  const ev = await waitFor('漏召回事件', async () => ((await admin.get(`/events?project=${ids.game}&type=missed-recall&open=all`)).body.events as any[]).find((x) => x.memoryId === mem.L1));
  expect(ev.payload.task).toContain(prompt);
  expect(ev.payload.files).toEqual(['src/shop/i18n.ts']);
  const run = await triggerDone(mem.L1!, true);
  expect(run.summary).toMatchObject({ applied: 1, suggestions: { relearn: 1 } });
  const [p] = (await proposalsFor(mem.L1!)).filter((x) => x.kind === 'relearn');
  expect(p.status).toBe('applied');
  const l = await memory(mem.L1!);
  expect(l.triggers.keywords).toContain('繁体');
  expect(l.triggers.files).toContain('src/shop/i18n.ts');
  expect(l.triggers.errorSignatures).toEqual(['E_I18N_KEY_MISSING']);
  // 改写生效 → 漏召回事件关闭
  const evAfter = ((await admin.get(`/events?project=${ids.game}&type=missed-recall&open=all`)).body.events as any[]).find((x) => x.id === ev.id);
  expect(evAfter?.status).toBe('resolved');

  await ok(await e.run(['sync'], envB(), { cwd }));
  const again = injected(await hook(envB(), 'UserPromptSubmit', { session_id: 'p2-miss-2', cwd, prompt }));
  expect(again).toContain('多语言包缺键导致启动崩溃');
  const edit = injected(await hook(envB(), 'PreToolUse', { session_id: 'p2-miss-3', cwd, tool_name: 'Edit', tool_input: { file_path: join(cwd, 'src/shop/i18n.ts'), old_string: 'a', new_string: 'b' } }));
  expect(edit).toContain('多语言包缺键导致启动崩溃');
});

test('场景 6 依赖升级自动复查：员工端同步时检测到 left-pad 1.3.0 → 2.0.0 → 上报版本不符 → 触发复审 → 过期', async () => {
  mem.U1 = await seed('P2-UPGRADE', 'src/pad.ts', 'left-pad 1.x 下补零要传字符串。');
  expect((await memory(mem.U1!)).appliesTo).toEqual([{ pkg: 'left-pad', range: '1.x' }]);
  const cwd = e.dirs.repoB;
  await ok(await e.run(['sync'], envB(), { cwd }));
  expect((await runs()).some((r) => r.kind === 'trigger' && r.scope.ids?.includes(mem.U1))).toBe(false);
  write(cwd, 'package.json', JSON.stringify({ name: 'shop', dependencies: { 'left-pad': '2.0.0' } }, null, 2));
  await ok(await e.run(['sync'], envB(), { cwd }));
  const ev = ((await admin.get(`/events?project=${ids.game}&type=version-mismatch`)).body.events as any[]).find((x) => x.memoryId === mem.U1);
  expect(ev.payload).toMatchObject({ pkg: 'left-pad', from: '1.3.0', to: '2.0.0', range: '1.x', reason: 'upgrade' });
  const run = await triggerDone(mem.U1!);
  expect(run.scope.reason).toContain('依赖升级后版本不符：left-pad 1.3.0 → 2.0.0');
  expect(run.summary).toMatchObject({ applied: 1, suggestions: { expire: 1 } });
  expect((await memory(mem.U1!)).status).toBe('expired');
  git(cwd, 'checkout', '-q', '--', 'package.json');
});

test('场景 8 对整理 AI 说：维护者下指令 → 预览合并建议 → 确认后执行', async () => {
  mem.K1 = await seed('P2-COMMAND-1', 'src/pay-callback.ts');
  mem.K2 = await seed('P2-COMMAND-2', 'src/pay-verify.ts');
  const r = await alice.post('/curator/commands', { text: '把讲支付回调验签的几条合并', projectId: ids.game });
  expect(r.status).toBe(200);
  expect(r.body.command.status).toBe('preview');
  expect(r.body.reply).toContain('支付回调验签');
  expect(r.body.proposals).toHaveLength(1);
  expect(r.body.proposals[0]).toMatchObject({ kind: 'merge', status: 'proposed', memoryIds: [mem.K1, mem.K2] });
  // 预览不执行（即使执行模式是直接执行）
  expect((await memory(mem.K2!)).status).toBe('active');
  const c = await alice.post(`/curator/commands/${r.body.command.id}/confirm`);
  expect(c.status).toBe(200);
  expect(c.body.error).toBeUndefined();
  expect(c.body.command.status).toBe('confirmed');
  expect(c.body.proposals[0].status).toBe('applied');
  expect(await memory(mem.K2!)).toMatchObject({ status: 'merged', mergedInto: mem.K1 });
});

test('场景 9 混合检索：中文同义表述经语义一侧命中，关键词一侧不命中', async () => {
  mem.H1 = await seed('P2-HYBRID', 'src/sync-api.ts');
  const q = encodeURIComponent('请求太频繁被服务器挡住了');
  const r = await waitFor('向量索引', async () => {
    const x = await http(e.server, tokens.Bbot).get(`/search?project=${ids.game}&q=${q}`);
    return x.body.hits?.some((h: any) => h.entry.id === mem.H1) ? x : null;
  });
  expect(r.body.mode).toBe('hybrid');
  const hit = r.body.hits.find((h: any) => h.entry.id === mem.H1);
  expect(hit.reason).toMatch(/^语义：相似度/);
  expect(hit.reason).not.toContain('关键词');
  // 关键词表述照常命中（关键词一侧）
  const kw = await http(e.server, tokens.Bbot).get(`/search?project=${ids.game}&q=${encodeURIComponent('限流')}`);
  expect(kw.body.hits.find((h: any) => h.entry.id === mem.H1).reason).toContain('关键词');
  // 无关表述不命中
  const none = await http(e.server, tokens.Bbot).get(`/search?project=${ids.game}&q=${encodeURIComponent('刘海屏按钮被遮挡')}`);
  expect(none.body.hits.some((h: any) => h.entry.id === mem.H1)).toBe(false);
});

test('场景 10 冷启动导入：matriarch import 从带验证说明的修复提交产出候选并经过审查；没有验证的不入库', async () => {
  const r = e.dirs.repo;
  write(r, 'src/report.ts', 'export const fmt = (d: Date, tz: string) => d.toLocaleString("zh-CN", { timeZone: tz });\n');
  git(r, 'add', '-A');
  git(r, 'commit', '-qm', 'fix: 导出报表时间差 8 小时 IMPORT-MARK\n\n原因：导出用了 UTC。\n验证：本地导出 3 份报表与数据库时间一致');
  write(r, 'src/log-level.ts', 'export const level = "warn";\n');
  git(r, 'add', '-A');
  git(r, 'commit', '-qm', 'fix: 调整日志级别 NOVERIFY-MARK');
  write(r, 'src/readme-only.ts', 'export const doc = 1;\n');
  git(r, 'add', '-A');
  git(r, 'commit', '-qm', 'chore: 整理目录');

  const dry = await ok(await e.run(['import', '--git', '5', '--dry-run'], envA()));
  expect(dry).toContain('共 2 个候选');
  expect(dry).toContain('预计模型调用 ≤ 4 次');
  const out = await ok(await e.run(['import', '--git', '5', '--yes'], envA()));
  expect(out).toContain('入库，待批准');
  expect(out).toContain('不值得记录');
  expect(out).toContain('入库待批准 1');
  const list = (await admin.get(`/memories?project=${ids.game}&status=pending&limit=200`)).body.memories as any[];
  const imported = list.find((m) => m.title === '导出报表时间差 8 小时');
  expect(imported).toBeTruthy();
  const m = await memory(imported.id);
  expect(m.source.kind).toBe('import');
  expect(m.review.score).toBe(92);
  expect(m.body.verification).toContain('本地导出 3 份报表');
  expect(list.some((x) => x.title === '日志级别调整')).toBe(false);
  const audit = (await admin.get(`/audit?target=${imported.id}&limit=20`)).body.entries as any[];
  expect(audit.some((a) => a.action === 'review-pass')).toBe(true);
});

test('场景 4 抽查：推翻一次 AI 删除 → 自动撤销；推翻率超限 → 整理 AI 被暂停，之后只能产生待确认建议', async () => {
  const cards = (await admin.get('/spot-checks?status=pending')).body.spotChecks as any[];
  const curator = cards.filter((c) => c.role === 'curator');
  expect(curator.map((c) => c.action).sort()).toEqual(['delete', 'expire', 'merge', 'relearn', 'update']);
  // 抽查只能由人类处理
  expect((await abot.get('/spot-checks')).status).toBe(403);

  const del = curator.find((c) => c.action === 'delete');
  expect(del.memoryIds).toEqual([mem.S2]);
  expect(del.reason).toContain('完全重复');
  expect((await admin.post(`/spot-checks/${del.id}/overturn`, { note: '不是重复：讲的是另一个缓存键' })).body.spotCheck.status).toBe('overturned');
  expect((await memory(mem.S2!)).status).toBe('active');
  const settings = async () => (await admin.get('/settings')).body.settings;
  expect((await settings()).aiRolePaused.curator).toBe(false);

  // 再推翻一次（过期）、确认其余三张：已处理 5 张、推翻 2 张（0.4 > 0.3）→ 暂停
  const exp = curator.find((c) => c.action === 'expire');
  expect((await admin.post(`/spot-checks/${exp.id}/overturn`, {})).status).toBe(200);
  expect((await memory(mem.U1!)).status).toBe('active');
  const rest = curator.filter((c) => c.action !== 'delete' && c.action !== 'expire');
  for (const [i, c] of rest.entries()) {
    expect((await admin.post(`/spot-checks/${c.id}/confirm`)).status).toBe(200);
    expect((await settings()).aiRolePaused.curator).toBe(i === rest.length - 1);
  }
  expect((await notifications(admin)).some((n) => n.kind === 'ai-paused' && n.payload.role === 'curator' && n.payload.reason === 'spot-check')).toBe(true);
  expect((await notifications(admin)).some((n) => n.kind === 'overturned' && n.payload.spotCheckId === del.id)).toBe(false); // 推翻者本人不收

  // 暂停后：直接执行模式下复审也只产生待确认建议
  expect((await settings()).executionMode).toBe('direct');
  const r = await admin.post('/reviews?wait=1', { scope: { ids: [mem.S1, mem.S2] } });
  expect(r.body.run.summary).toMatchObject({ applied: 0, suggestions: { delete: 1 } });
  const [p] = (await admin.get(`/reviews/${r.body.run.id}`)).body.proposals;
  expect(p).toMatchObject({ kind: 'delete', status: 'proposed', mustConfirm: true });
  expect(p.mustReason).toContain('暂停');
  expect((await memory(mem.S2!)).status).toBe('active');
  // 只有人类能恢复
  expect((await abot.post('/ai/roles/curator/unpause')).status).toBe(403);
  expect((await admin.post('/ai/roles/curator/unpause')).status).toBe(200);
  expect((await settings()).aiRolePaused.curator).toBe(false);
});

test('场景 7 每周简报：到点（设置里的星期与小时 = 现在）由维护任务生成上周简报并通知管理员；可手动重新生成（整理 AI 撰写）', async () => {
  const now = new Date();
  expect((await admin.patch('/settings', { brief: { enabled: true, weekday: now.getDay(), hour: now.getHours() } })).status).toBe(200);
  const brief = await waitFor('每周简报', async () => ((await admin.get('/briefs')).body.briefs as any[])[0]);
  expect(brief.week).toMatch(/^\d{4}-W\d{2}$/);
  expect(Date.parse(brief.stats.until)).toBeLessThanOrEqual(now.getTime());
  expect(Date.parse(brief.stats.until) - Date.parse(brief.stats.since)).toBeGreaterThanOrEqual(6.9 * 86400_000);
  expect(brief.text.length).toBeGreaterThan(0);
  const notice = (await notifications(admin)).find((n) => n.kind === 'weekly-brief');
  expect(notice?.payload).toMatchObject({ briefId: brief.id, week: brief.week });
  // 普通成员看不到简报
  expect((await http(e.server, tokens.B).get('/briefs')).status).toBe(403);
  // 管理员手动重新生成：整理 AI 撰写正文，同一周原地更新、不重复通知
  const again = await admin.post('/briefs/run');
  expect(again.status).toBe(200);
  expect(again.body.brief).toMatchObject({ id: brief.id, week: brief.week });
  expect(again.body.brief.text).toContain('E2E-BRIEF');
  expect((await admin.get(`/briefs/${brief.id}`)).body.brief.text).toContain('E2E-BRIEF');
  expect((await notifications(admin)).filter((n) => n.kind === 'weekly-brief')).toHaveLength(1);
});

test('全程没有写入 HOME：子进程的主目录仍然为空', () => {
  expect(e.homeSnapshot()).toEqual(homeBefore);
});
