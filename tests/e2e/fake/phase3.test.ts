/**
 * 三期端到端（设计 §17 三期场景、§10 镜像、§7.6 检查规则）：编译后的 output/matriarch-server 与 output/matriarch
 * + fake 模型脚本（生成 e2e-gen-p3、审查 e2e-rev-p3、整理 e2e-curator-p3）。
 * 服务端以 MATRIARCH_MAINTENANCE_INTERVAL_MS=1000 启动（每小时一次的镜像重试推送每秒跑一次）。
 * 远程镜像推到 temp/e2e/<时间戳>/ 下的 `git init --bare` 仓库（file://），不访问任何外部服务。
 * 测试按顺序共享状态（同一个服务端、同一组仓库）。
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { http, listFiles, McpClient, startE2E, type E2E } from './setup';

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

function git(cwd: string, ...args: string[]): string {
  if (!cwd.startsWith(e.dirs.root)) throw new Error(`git 只允许在 ${e.dirs.root} 下运行`);
  const p = Bun.spawnSync(['git', '-c', 'core.quotepath=false', ...args], { cwd, env: { PATH: process.env.PATH ?? '', HOME: e.dirs.home, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: e.dirs.root, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.com', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.com' } });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

function gitOk(cwd: string, ...args: string[]): boolean {
  try {
    git(cwd, ...args);
    return true;
  } catch {
    return false;
  }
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

/** 轮询直到 fn 返回真值（服务端的异步处理：镜像队列、触发复审）。 */
async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 20_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`等待超时：${what}`);
    await Bun.sleep(100);
  }
}

const newFileDiff = (file: string) => `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+export const fixed = true;\n`;

/** A-bot 经 POST /capture 提交一条（fake 生成脚本按标记返回内容）。 */
async function capture(projectId: string, marker: string, diff: string, expectKind: 'active' | 'pending'): Promise<string> {
  const r = await abot.post('/capture', { projectId, source: { kind: 'agent', ref: '' }, tool: 'claude-code', diff, agentSummary: `${marker} 已修复并验证。` });
  if (r.status !== 200 || r.body.kind !== expectKind) throw new Error(`capture ${marker}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.memoryId;
}

const memory = async (id: string) => (await admin.get(`/memories/${id}`)).body.memory;
const runs = async () => (await admin.get('/reviews?limit=200')).body.runs as any[];
const events = async (projectId: string, type: string) => (await admin.get(`/events?project=${projectId}&type=${type}&open=all`)).body.events as any[];

// ---- 镜像工作区（<数据目录>/mirrors/<项目 id>.git）----

const wsOf = (code: string) => join(e.dirs.data, 'mirrors', `${ids[code]}.git`);
const mirrorStatus = async (projectId: string) => (await admin.get(`/projects/${projectId}/mirror`)).body.status;
/** 等镜像队列清空（drain 异步执行）。 */
const mirrorIdle = (projectId: string) => waitFor(`镜像队列清空 ${projectId}`, async () => {
  const s = await mirrorStatus(projectId);
  return s.pending === 0 ? s : null;
});
const commitCount = (repo: string, ref = 'HEAD') => Number(git(repo, 'rev-list', '--count', ref));
const lastCommit = (repo: string, ref = 'HEAD') => {
  const [author, subject] = git(repo, 'log', '-1', '--format=%an <%ae>%x00%s', ref).split('\0');
  return { author, subject };
};
/** 历史中出现过的所有文件路径。 */
const filesInHistory = (repo: string, ref = 'HEAD') => new Set(git(repo, 'log', '--format=', '--name-only', ref).split('\n').filter(Boolean));
const trackedFiles = (repo: string, ref = 'HEAD') => git(repo, 'ls-tree', '-r', '--name-only', ref).split('\n').filter(Boolean).sort();

beforeAll(async () => {
  e = await startE2E({ serverEnv: { MATRIARCH_MAINTENANCE_INTERVAL_MS: '1000' } });
  homeBefore = e.homeSnapshot();
});

afterAll(async () => {
  await e?.stop();
});

test('准备：三个项目（game 检查规则 / mir 本地镜像 / ops 远程镜像）、成员与角色；fake 生成 / 审查 / 整理模型', async () => {
  const login = await http(e.server).post('/auth/login', { name: 'admin', password: '7410' });
  expect(login.status).toBe(200);
  tokens.admin = login.body.token;
  ids.admin = login.body.member.id;
  admin = http(e.server, tokens.admin);

  for (const [code, name] of [['game', '游戏'], ['mir', '镜像本地'], ['ops', '镜像远程']] as const) {
    const r = await admin.post('/projects', { code, name });
    expect(r.status).toBe(200);
    ids[code] = r.body.project.id;
  }
  expect((await admin.post('/members', { name: 'alice', kind: 'human', password: 'pw-alice' })).status).toBe(200);
  const members = (await admin.get('/members')).body.members as any[];
  ids.A = members.find((x) => x.name === 'alice').id;
  ids.Abot = members.find((x) => x.ownerId === ids.A).id;
  for (const code of ['game', 'mir', 'ops']) {
    const pid = ids[code]!;
    const roles = [{ memberId: ids.A, role: 'maintainer' }, { memberId: ids.Abot, role: 'member' }];
    const existing = (await admin.get(`/projects/${pid}/roles`)).body.roles.map((r: any) => ({ memberId: r.memberId, role: r.role }));
    expect((await admin.put(`/projects/${pid}/roles`, { roles: [...existing.filter((r: any) => !roles.some((x) => x.memberId === r.memberId)), ...roles] })).status).toBe(200);
  }
  tokens.Abot = (await admin.post(`/members/${ids.Abot}/tokens`, { label: 'e2e' })).body.token;
  tokens.A = (await http(e.server).post('/auth/login', { name: 'alice', password: 'pw-alice' })).body.token;
  alice = http(e.server, tokens.A);
  abot = http(e.server, tokens.Abot);

  expect((await admin.post('/types', { name: '自动生效', approval: 'auto', threshold: 85 })).status).toBe(200);
  expect((await admin.put('/models', {
    generator: { kind: 'fake', script: 'e2e-gen-p3' }, reviewer: { kind: 'fake', script: 'e2e-rev-p3' }, curator: { kind: 'fake', script: 'e2e-curator-p3' },
  })).status).toBe(200);
  const patched = await admin.patch('/settings', {
    captureDailyLimit: 100,
    executionMode: 'direct',
    spotCheck: { rates: { 'review-pass': 0, 'auto-activate': 0, update: 0, expire: 0, merge: 0, delete: 0, promote: 0, relearn: 0 } },
  });
  expect(patched.status).toBe(200);
  expect(patched.body.settings.realtime).toBe('poll');
});

// ---------------------------------------------------------------------------
// 场景 1：记忆 Git 镜像（本地）
// ---------------------------------------------------------------------------

test('镜像本地：开启时全量导出为一个提交（作者 = 开启的管理员）；重复开启不产生空提交', async () => {
  mem.base = await capture(ids.mir!, 'P3-MIR-0', newFileDiff('src/mir0.ts'), 'active');
  const ws = wsOf('mir');
  expect(existsSync(ws)).toBe(false);
  // 带凭据的远程地址一律拒绝
  expect((await admin.put(`/projects/${ids.mir}/mirror`, { mode: 'remote', url: 'https://user:secret@example.com/x.git' })).status).toBe(422);
  // 非管理员（Agent）不能设置
  expect((await abot.put(`/projects/${ids.mir}/mirror`, { mode: 'local' })).status).toBe(403);

  const put = await admin.put(`/projects/${ids.mir}/mirror`, { mode: 'local' });
  expect(put.status).toBe(200);
  expect(put.body.mirror).toEqual({ mode: 'local', url: null, branch: 'main' });
  const st = await mirrorIdle(ids.mir!);
  expect(st).toMatchObject({ mode: 'local', lastError: null });
  expect(existsSync(join(ws, '.git'))).toBe(true);
  expect(commitCount(ws)).toBe(1);
  expect(st.lastCommit).toBe(git(ws, 'rev-parse', 'HEAD'));
  expect(lastCommit(ws)).toEqual({ author: `admin <${ids.admin}@matriarch.local>`, subject: 'sync: full export (1 memories)' });
  expect(trackedFiles(ws)).toEqual([`自动生效/${mem.base}.md`]);
  const md = readFileSync(join(ws, '自动生效', `${mem.base}.md`), 'utf8');
  expect(md).toContain('title: "镜像基线条目"');
  expect(md).toContain('status: "active"');
  expect(md).toContain('## 验证\n\n冷启动从 3 秒降到 1 秒');

  // 再次开启：工作区已与数据库一致 → 不产生提交
  expect((await admin.put(`/projects/${ids.mir}/mirror`, { mode: 'local' })).status).toBe(200);
  await mirrorIdle(ids.mir!);
  expect(commitCount(ws)).toBe(1);
});

test('镜像本地：每次变更一个提交、作者是操作者；待审核从不进入镜像，生效 / 修改 / 过期 / 删除各一个提交', async () => {
  const ws = wsOf('mir');
  // 待审核：不入镜像
  mem.pending = await capture(ids.mir!, 'P3-MIR-PENDING', newFileDiff('src/mirp.ts'), 'pending');
  mem.m1 = await capture(ids.mir!, 'P3-MIR-1', newFileDiff('src/mir1.ts'), 'pending');
  await Bun.sleep(300);
  await mirrorIdle(ids.mir!);
  expect(commitCount(ws)).toBe(1);

  // 管理员批准 → 一个提交，作者 admin
  expect((await admin.post(`/memories/${mem.m1}/approve`)).status).toBe(200);
  await waitFor('批准后的镜像提交', async () => commitCount(ws) === 2);
  await mirrorIdle(ids.mir!);
  expect(commitCount(ws)).toBe(2);
  expect(lastCommit(ws).author).toBe(`admin <${ids.admin}@matriarch.local>`);
  expect(lastCommit(ws).subject).toBe(`add: 镜像待批准条目 (${mem.m1}) [active v1]`);
  const file = join(ws, '项目知识', `${mem.m1}.md`);
  expect(readFileSync(file, 'utf8')).toContain('status: "active"');

  // 维护者 alice 修改 → 一个提交，作者 alice
  const m1 = await memory(mem.m1!);
  const edit = await alice.patch(`/memories/${mem.m1}`, { baseVersion: m1.version, patch: { title: '镜像条目已修订' } });
  expect(edit.status).toBe(200);
  await waitFor('修改后的镜像提交', async () => commitCount(ws) === 3);
  await mirrorIdle(ids.mir!);
  expect(commitCount(ws)).toBe(3);
  expect(lastCommit(ws)).toEqual({ author: `alice <${ids.A}@matriarch.local>`, subject: `update: 镜像条目已修订 (${mem.m1}) [active v2]` });
  expect(readFileSync(file, 'utf8')).toContain('title: "镜像条目已修订"');

  // 整理 AI 让它过期（直接执行模式）→ 仍在镜像里（expired），作者是 AI 角色
  const r = await admin.post('/reviews?wait=1', { scope: { ids: [mem.m1] } });
  expect(r.status).toBe(200);
  expect(r.body.run.summary).toMatchObject({ applied: 1, suggestions: { expire: 1 } });
  expect((await memory(mem.m1!)).status).toBe('expired');
  await waitFor('过期后的镜像提交', async () => commitCount(ws) === 4);
  await mirrorIdle(ids.mir!);
  expect(commitCount(ws)).toBe(4);
  expect(lastCommit(ws).author).toBe('Matriarch curator AI <curator@matriarch.local>');
  expect(lastCommit(ws).subject).toBe(`update: 镜像条目已修订 (${mem.m1}) [expired v2]`);
  expect(readFileSync(file, 'utf8')).toContain('status: "expired"');

  // 删除到回收站 → 文件移除，一个提交，作者 admin
  expect((await admin.post(`/memories/${mem.m1}/delete`)).status).toBe(200);
  await waitFor('删除后的镜像提交', async () => commitCount(ws) === 5);
  await mirrorIdle(ids.mir!);
  expect(commitCount(ws)).toBe(5);
  expect(lastCommit(ws)).toEqual({ author: `admin <${ids.admin}@matriarch.local>`, subject: `remove: 镜像条目已修订 (${mem.m1}) [recycled]` });
  expect(existsSync(file)).toBe(false);
  expect(trackedFiles(ws)).toEqual([`自动生效/${mem.base}.md`]);

  // 待审核条目从未出现在任何提交里
  const hist = filesInHistory(ws);
  expect([...hist].some((p) => p.includes(mem.pending!))).toBe(false);
  expect(hist.has(`项目知识/${mem.m1}.md`)).toBe(true);
  expect(git(ws, 'status', '--porcelain')).toBe('');
});

// ---------------------------------------------------------------------------
// 场景 2：彻底删除后 Git 历史仍有内容，并给出提示
// ---------------------------------------------------------------------------

test('彻底删除：清空回收站返回 mirrorWarning；记忆从库里消失，但内容仍在 Git 历史中（系统不改写历史）', async () => {
  const ws = wsOf('mir');
  const before = commitCount(ws);
  const purge = await admin.post(`/recycle/purge?project=${ids.mir}`);
  expect(purge.status).toBe(200);
  expect(purge.body).toEqual({ purged: 1, mirrorWarning: { projects: ['mir'] } });
  expect((await admin.get(`/memories/${mem.m1}`)).status).toBe(404);
  await Bun.sleep(300);
  await mirrorIdle(ids.mir!);
  // 历史没被改写：提交数不变，被删除的内容仍可从历史里取回
  expect(commitCount(ws)).toBe(before);
  expect(existsSync(join(ws, '项目知识', `${mem.m1}.md`))).toBe(false);
  const old = git(ws, 'show', `HEAD~1:项目知识/${mem.m1}.md`);
  expect(old).toContain('镜像条目已修订');
  expect(old).toContain('CSV 开头写 UTF-8 BOM');
  expect(git(ws, 'log', '--all', '-p')).toContain('Excel 打开 3 份导出文件均正常');
  // 未开启镜像的项目清空回收站不带提示
  const plain = await admin.post(`/recycle/purge?project=${ids.game}`);
  expect(plain.body).toEqual({ purged: 0 });
});

// ---------------------------------------------------------------------------
// 场景 1：记忆 Git 镜像（远程，file:// bare 仓库）与单向
// ---------------------------------------------------------------------------

test('镜像远程：推送到 bare 仓库；每次变更一个提交，作者是操作者；远程与工作区一致', async () => {
  const remote = join(e.dirs.root, 'remote.git');
  git(e.dirs.root, 'init', '-q', '--bare', '-b', 'main', remote);
  mem.ops0 = await capture(ids.ops!, 'P3-OPS-0', newFileDiff('src/ops0.ts'), 'active');
  const put = await admin.put(`/projects/${ids.ops}/mirror`, { mode: 'remote', url: `file://${remote}`, branch: 'main' });
  expect(put.status).toBe(200);
  expect(put.body.mirror).toEqual({ mode: 'remote', url: `file://${remote}`, branch: 'main' });
  const ws = wsOf('ops');
  let st = await waitFor('首次推送', async () => {
    const s = await mirrorStatus(ids.ops!);
    return s.pending === 0 && s.lastPushAt ? s : null;
  });
  expect(st.lastError).toBeNull();
  expect(commitCount(remote, 'main')).toBe(1);
  expect(git(remote, 'rev-parse', 'main')).toBe(git(ws, 'rev-parse', 'HEAD'));
  expect(lastCommit(remote, 'main')).toEqual({ author: `admin <${ids.admin}@matriarch.local>`, subject: 'sync: full export (1 memories)' });

  // 新记忆自动生效 → 一个提交并推送，作者是"类型策略"AI
  const pushedBefore = st.lastPushAt;
  mem.ops1 = await capture(ids.ops!, 'P3-OPS-1', newFileDiff('src/ops1.ts'), 'active');
  st = await waitFor('第二次推送', async () => {
    const s = await mirrorStatus(ids.ops!);
    return s.pending === 0 && s.lastPushAt !== pushedBefore ? s : null;
  });
  expect(st.lastError).toBeNull();
  expect(commitCount(remote, 'main')).toBe(2);
  expect(git(remote, 'rev-parse', 'main')).toBe(git(ws, 'rev-parse', 'HEAD'));
  expect(lastCommit(remote, 'main')).toEqual({ author: 'Matriarch type-policy AI <type-policy@matriarch.local>', subject: `add: 滚动发布时连接被重置 (${mem.ops1}) [active v1]` });
  expect(trackedFiles(remote, 'main')).toEqual([`自动生效/${mem.ops0}.md`, `自动生效/${mem.ops1}.md`].sort());
});

test('镜像远程单向：有人直接往远程推了提交 → 下一次推送失败并记 mirror-failed，不拉取、不合并、不强推；远程内容从不回流', async () => {
  const remote = join(e.dirs.root, 'remote.git');
  const ws = wsOf('ops');
  // 有人绕过 Matriarch 直接往镜像仓库推了一个提交
  const foreign = join(e.dirs.root, 'foreign');
  git(e.dirs.root, 'clone', '-q', remote, foreign);
  write(foreign, 'README.md', 'FOREIGN-CONTENT 有人手改了镜像\n');
  write(foreign, '自动生效/hand-written.md', 'FOREIGN-CONTENT\n');
  git(foreign, 'add', '-A');
  git(foreign, 'commit', '-qm', 'foreign commit');
  git(foreign, 'push', '-q', 'origin', 'HEAD:main');
  const foreignHead = git(foreign, 'rev-parse', 'HEAD');
  expect(git(remote, 'rev-parse', 'main')).toBe(foreignHead);
  const localBefore = commitCount(ws);

  mem.ops2 = await capture(ids.ops!, 'P3-OPS-2', newFileDiff('src/ops2.ts'), 'active');
  const st = await waitFor('推送失败', async () => {
    const s = await mirrorStatus(ids.ops!);
    return s.pending === 0 && s.lastError ? s : null;
  });
  expect(st.lastError).toContain('非快进');
  const failed = (await events(ids.ops!, 'mirror-failed')).filter((x) => x.status === 'open');
  expect(failed).toHaveLength(1);
  expect(failed[0].payload).toMatchObject({ url: `file://${remote}`, branch: 'main', nonFastForward: true });
  // 本地提交保留（一个变更一个提交）；远程没被强推覆盖
  expect(commitCount(ws)).toBe(localBefore + 1);
  expect(lastCommit(ws).subject).toBe(`add: 日志盘被写满 (${mem.ops2}) [active v1]`);
  expect(git(remote, 'rev-parse', 'main')).toBe(foreignHead);
  // 单向：远程那条提交的对象根本不在工作区里（从未 fetch），手写的文件也没有回流
  expect(gitOk(ws, 'cat-file', '-e', `${foreignHead}^{commit}`)).toBe(false);
  expect(git(ws, 'log', '--all', '--format=%H')).not.toContain(foreignHead);
  expect(existsSync(join(ws, 'README.md'))).toBe(false);
  expect(existsSync(join(ws, '自动生效', 'hand-written.md'))).toBe(false);
  expect(git(ws, 'log', '--all', '-p')).not.toContain('FOREIGN-CONTENT');

  // 再一次变更（维护任务每秒也在重试推送）：仍然失败、仍不回流，事件不重复
  mem.ops3 = await capture(ids.ops!, 'P3-OPS-3', newFileDiff('src/ops3.ts'), 'active');
  await waitFor('第二个本地提交', async () => commitCount(ws) === localBefore + 2);
  await mirrorIdle(ids.ops!);
  await Bun.sleep(1500);
  expect((await mirrorStatus(ids.ops!)).lastError).toContain('非快进');
  expect(git(remote, 'rev-parse', 'main')).toBe(foreignHead);
  expect(gitOk(ws, 'cat-file', '-e', `${foreignHead}^{commit}`)).toBe(false);
  expect(existsSync(join(ws, 'README.md'))).toBe(false);
  expect((await events(ids.ops!, 'mirror-failed')).filter((x) => x.status === 'open')).toHaveLength(1);

  // 人类在远程仓库处理（把分支退回 Matriarch 最后推送的提交）→ 下一次重试推送成功，事件自动关闭
  const lastPushed = git(ws, 'rev-parse', 'HEAD~2');
  git(remote, 'update-ref', 'refs/heads/main', lastPushed);
  const healed = await waitFor('重试推送成功', async () => {
    const s = await mirrorStatus(ids.ops!);
    return s.lastError === null ? s : null;
  });
  expect(healed.pending).toBe(0);
  expect(git(remote, 'rev-parse', 'main')).toBe(git(ws, 'rev-parse', 'HEAD'));
  expect(commitCount(remote, 'main')).toBe(4);
  const ev = (await events(ids.ops!, 'mirror-failed')).find((x) => x.id === failed[0].id);
  expect(ev.status).toBe('resolved');
});

// ---------------------------------------------------------------------------
// 场景 3：带检查规则的记忆
// ---------------------------------------------------------------------------

const PIT_DIFF = [
  'diff --git a/src/money.ts b/src/money.ts',
  '--- a/src/money.ts',
  '+++ b/src/money.ts',
  '@@ -1,2 +1,2 @@',
  ' export const cents = (yuan: number) => Math.round(yuan * 100);',
  '-export const total = (a: number, b: number) => Number((a + b).toFixed(2));',
  '+export const total = (a: number, b: number) => (cents(a) + cents(b)) / 100;',
  '',
].join('\n');
const RULE = { kind: 'regex', pattern: '\\.toFixed\\(', files: ['src/**/*.ts'], message: '金额不要用 toFixed 舍入（浮点误差会差一分），改用整数分计算' };
const FIXED = 'export const cents = (yuan: number) => Math.round(yuan * 100);\nexport const total = (a: number, b: number) => (cents(a) + cents(b)) / 100;\n';
/** 重新引入踩坑写法：第 2 行与第 4 行（两行文字不同）。 */
const PIT = 'export const cents = (yuan: number) => Math.round(yuan * 100);\nexport const total = (a: number, b: number) => Number((a + b).toFixed(2));\n\nexport const show = (n: number) => `¥${n.toFixed(2)}`;\n';

test('检查规则：生成 AI 起草规则，自检与审查保留；记忆自动生效；员工端同步后索引带规则', async () => {
  const r = e.dirs.repo;
  git(r, 'init', '-q', '-b', 'main');
  write(r, 'src/money.ts', FIXED);
  write(r, '.gitignore', '.matriarch.json\n.matriarch/\n');
  git(r, 'add', '-A');
  git(r, 'commit', '-qm', 'init');
  await ok(await e.run(['profile', 'add', '--name', 'bot', '--token', tokens.Abot!, '--server', e.server], envA()));
  await ok(await e.run(['bind', '--project', 'game', '--profile', 'bot'], envA()));

  mem.rule = await capture(ids.game!, 'P3-RULE', PIT_DIFF, 'active');
  const m = await memory(mem.rule!);
  expect(m.status).toBe('active');
  expect(m.checkRule).toEqual(RULE);
  expect(m.review.comments).not.toContain('检查规则已丢弃');

  await ok(await e.run(['sync'], envA()));
  // 修复后的代码不触发
  const clean = await e.run(['check', '--ci'], envA());
  expect(clean.code).toBe(0);
  expect(clean.stdout).toContain('未发现已知的坑');
});

test('检查规则：重新引入踩坑写法 → PostToolUse hook 护栏在预算内注入（编译产物里的 Worker 正则执行器可用）', async () => {
  const cwd = e.dirs.repo;
  write(cwd, 'src/money.ts', PIT);
  const t0 = Date.now();
  const out = injected(await hook(envA(), 'PostToolUse', {
    session_id: 'p3-guard-1', cwd, tool_name: 'Edit',
    tool_input: { file_path: join(cwd, 'src/money.ts'), old_string: '(cents(a) + cents(b)) / 100', new_string: 'Number((a + b).toFixed(2))' },
    tool_response: { filePath: join(cwd, 'src/money.ts'), success: true },
  }));
  expect(Date.now() - t0).toBeLessThan(5000);
  expect(out).toContain(`src/money.ts:2 这段写法正是《金额不要用 toFixed 四舍五入》里的坑：${RULE.message}`);
  expect(out).toContain('src/money.ts:4');
  expect(out).toContain(`get_memory ${mem.rule}`);
  // 同一会话同一位置只提示一次
  const again = injected(await hook(envA(), 'PostToolUse', {
    session_id: 'p3-guard-1', cwd, tool_name: 'Edit',
    tool_input: { file_path: join(cwd, 'src/money.ts'), old_string: 'x', new_string: 'y' },
    tool_response: { success: true },
  }));
  expect(again).not.toContain('src/money.ts:2');
});

test('检查规则：matriarch check --ci 检出并退出 1；rules export + check --ci --rules 离线可用（无档案、无服务端）', async () => {
  const r = await e.run(['check', '--ci'], envA());
  expect(r.code).toBe(1);
  expect(r.stdout).toContain(`src/money.ts:2 ${RULE.message}（记忆 ${mem.rule}）`);
  expect(r.stdout).toContain(`src/money.ts:4 ${RULE.message}（记忆 ${mem.rule}）`);

  const rulesFile = join(e.dirs.root, 'ci-rules.json');
  const exp = await ok(await e.run(['rules', 'export', '--out', rulesFile], envA()));
  expect(exp).toContain('已导出 1 条检查规则');
  const exported = JSON.parse(readFileSync(rulesFile, 'utf8'));
  expect(exported.rules).toEqual([{ memoryId: mem.rule, title: '金额不要用 toFixed 四舍五入', rule: RULE }]);

  // CI：另一份检出，没有 .matriarch.json，MATRIARCH_HOME 为空（无档案、无服务端地址）
  const ci = join(e.dirs.root, 'ci-checkout');
  git(e.dirs.root, 'clone', '-q', e.dirs.repo, ci);
  write(ci, 'src/money.ts', PIT);
  const ciHome = join(e.dirs.root, 'ci-home');
  mkdirSync(ciHome, { recursive: true });
  const offline = await e.run(['check', '--ci', '--rules', rulesFile], { MATRIARCH_HOME: ciHome }, { cwd: ci });
  expect(offline.code).toBe(1);
  expect(offline.stdout).toContain(`src/money.ts:2 ${RULE.message}（记忆 ${mem.rule}）`);
  expect(offline.stdout).toContain('src/money.ts:4');
  expect(listFiles(ciHome)).toEqual([]);
  // 修好后通过
  write(ci, 'src/money.ts', FIXED);
  const passed = await e.run(['check', '--ci', '--rules', rulesFile], { MATRIARCH_HOME: ciHome }, { cwd: ci });
  expect(passed.code).toBe(0);
});

test('检查规则：命中上报为 pit-recurred 事件 → 触发复审并由 fake 整理 AI 完成；作者收到通知', async () => {
  await ok(await e.run(['sync'], envA()));
  const ev = await waitFor('pit-recurred 事件', async () => (await events(ids.game!, 'pit-recurred')).find((x) => x.memoryId === mem.rule));
  expect(ev.payload).toMatchObject({ file: 'src/money.ts', line: 2, reportedBy: ids.Abot });
  expect(ev.payload.excerpt).toContain('toFixed(2)');
  // 同一记忆 + 文件只有一个事件（hook 与 check 的上报都去重了）
  expect((await events(ids.game!, 'pit-recurred')).filter((x) => x.memoryId === mem.rule)).toHaveLength(1);

  const run = await waitFor('坑复发触发的复审', async () =>
    (await runs()).find((r) => r.kind === 'trigger' && r.scope.ids?.includes(mem.rule) && (r.status === 'done' || r.status === 'failed')));
  expect(run.status).toBe('done');
  expect(run.error).toBeNull();
  expect(run.scope.reason).toBe('坑复发：src/money.ts:2');
  expect(run.summary).toMatchObject({ reviewed: 1, applied: 0 });
  expect((await memory(mem.rule!)).status).toBe('active');

  const notes = (await abot.get(`/sync?project=${ids.game}`)).body.notifications as any[];
  expect(notes.some((n) => n.kind === 'pit-recurred' && n.payload.memoryId === mem.rule && n.payload.file === 'src/money.ts' && n.payload.line === 2)).toBe(true);
});

test('检查规则：Agent 经 MCP 标误报只是待人确认的建议（护栏不再重复提示，CI 仍检出）；人类确认后不再检出、服务端不再记录；其他位置照常', async () => {
  const cwd = e.dirs.repo;
  const c = await mcp(envA(), cwd);
  const fp = await c.call('report_rule_false_positive', { id: mem.rule!, file: 'src/money.ts', line: 2 });
  c.close();
  expect(fp.isError).toBe(false);
  expect(fp.text).toContain('人类复核后生效');

  let hits = (await admin.get(`/memories/${mem.rule}/rule-hits`)).body;
  const hit2 = hits.hits.find((h: any) => h.file === 'src/money.ts' && h.line === 2);
  expect(hit2).toMatchObject({ falsePositive: false, falsePositiveSuggested: true });
  expect(hits.stats).toMatchObject({ falsePositives: 0 });

  // 护栏不再对 Agent 标过的位置重复提示；其他位置照常
  const out = injected(await hook(envA(), 'PostToolUse', {
    session_id: 'p3-guard-2', cwd, tool_name: 'Edit',
    tool_input: { file_path: join(cwd, 'src/money.ts'), old_string: 'a', new_string: 'b' },
    tool_response: { success: true },
  }));
  expect(out).not.toContain('src/money.ts:2 ');
  expect(out).toContain('src/money.ts:4 这段写法正是《金额不要用 toFixed 四舍五入》里的坑');

  // 未经人类确认：CI 仍检出，标出"待人确认"
  const pending = await e.run(['check', '--ci'], envA());
  expect(pending.code).toBe(1);
  expect(pending.stdout).toContain('src/money.ts:2 ');
  expect(pending.stdout).toContain('待人确认');

  // 人类确认
  const confirm = await admin.post(`/memories/${mem.rule}/rule-hits/${hit2.id}/false-positive`);
  expect(confirm.body.confirmed).toBe(true);
  hits = (await admin.get(`/memories/${mem.rule}/rule-hits`)).body;
  expect(hits.stats).toMatchObject({ falsePositives: 1 });

  const r = await e.run(['check', '--ci'], envA());
  expect(r.code).toBe(1);
  expect(r.stdout).not.toContain('src/money.ts:2 ');
  expect(r.stdout).toContain(`src/money.ts:4 ${RULE.message}`);

  // 服务端：同一位置再上报 → false-positive，不记录
  const again = await abot.post('/events', { type: 'pit-recurred', memoryId: mem.rule, payload: { file: 'src/money.ts', line: 2, excerpt: 'export const total = (a: number, b: number) => Number((a + b).toFixed(2));' } });
  expect(again.status).toBe(200);
  expect(again.body.status).toBe('false-positive');
  write(cwd, 'src/money.ts', FIXED);
});

// ---------------------------------------------------------------------------
// 场景 4：WebSocket 实时提示
// ---------------------------------------------------------------------------

/** 以 Agent 令牌打开实时提示连接（子协议认证）；返回收到的提示与打开结果。 */
function openWs(token: string, projectId?: string) {
  const url = `${e.server.replace(/^http/, 'ws')}/api/v1/ws${projectId ? `?project=${projectId}` : ''}`;
  const ws = new WebSocket(url, ['matriarch', `matriarch.${token}`]);
  const hints: { type: string; at: number }[] = [];
  ws.onmessage = (ev) => hints.push({ ...JSON.parse(String(ev.data)), at: Date.now() });
  const opened = new Promise<boolean>((resolve) => {
    ws.onopen = () => resolve(true);
    ws.onerror = () => resolve(false);
    ws.onclose = () => resolve(false);
  });
  return { ws, hints, opened };
}

/** 原始 HTTP 升级请求的状态码（用来断言 realtime=poll 时服务端拒绝）。 */
async function upgradeStatus(token: string): Promise<number> {
  const { request } = await import('node:http');
  const u = new URL(`${e.server}/api/v1/ws`);
  return new Promise((resolve, reject) => {
    const req = request({
      host: u.hostname, port: u.port, path: u.pathname,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Protocol': `matriarch, matriarch.${token}` },
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 101);
    });
    req.on('error', reject);
    req.end();
  });
}

test('WebSocket：realtime=poll 时服务端拒绝连接（409）', async () => {
  expect(await upgradeStatus(tokens.Abot!)).toBe(409);
  const { ws, opened, hints } = openWs(tokens.Abot!);
  expect(await opened).toBe(false);
  ws.close();
  expect(hints).toEqual([]);
});

test('WebSocket：realtime=websocket 时通知投递后客户端很快收到提示（只有提示，不带内容）；无效令牌被拒', async () => {
  expect((await admin.patch('/settings', { realtime: 'websocket', pollSeconds: 600 })).body.settings).toMatchObject({ realtime: 'websocket', pollSeconds: 600 });
  expect(await upgradeStatus('not-a-token')).toBe(401);
  expect(await upgradeStatus(tokens.Abot!)).toBe(101);

  mem.ws1 = await capture(ids.game!, 'P3-WS-1', newFileDiff('src/ws1.ts'), 'pending');
  const { ws, hints, opened } = openWs(tokens.Abot!);
  expect(await opened).toBe(true);
  expect(ws.protocol).toBe('matriarch'); // 令牌从不回显
  await Bun.sleep(100);
  const t0 = Date.now();
  expect((await admin.post(`/memories/${mem.ws1}/approve`)).status).toBe(200);
  const hint = await waitFor('通知提示', async () => hints.find((h) => h.type === 'notification'), 5000);
  expect(hint.at - t0).toBeLessThan(1000);
  expect(Object.keys(hints[0]!)).toEqual(['type', 'at']);
  ws.close();
});

test('WebSocket：员工端 MCP 后台连接，通知到达后几秒内进入本地收件箱（轮询间隔 600 秒，只能是实时提示触发的同步）', async () => {
  mem.ws2 = await capture(ids.game!, 'P3-WS-2', newFileDiff('src/ws2.ts'), 'pending');
  await ok(await e.run(['sync'], envA()));
  const inbox = async () => (await ok(await e.run(['inbox'], envA()))).includes('实时提示条目二');
  expect(await inbox()).toBe(false);
  const c = await mcp(envA(), e.dirs.repo);
  // 后台同步第一次（约 1 秒后）发现 realtime=websocket 并建立连接
  await Bun.sleep(3000);
  const t0 = Date.now();
  expect((await admin.post(`/memories/${mem.ws2}/approve`)).status).toBe(200);
  await waitFor('员工端收件箱出现通知', inbox, 8000);
  expect(Date.now() - t0).toBeLessThan(8000);
  c.close();
  expect((await admin.patch('/settings', { realtime: 'poll', pollSeconds: 30 })).status).toBe(200);
  expect(await upgradeStatus(tokens.Abot!)).toBe(409);
});

// ---------------------------------------------------------------------------
// 场景 5：更多 Agent 工具
// ---------------------------------------------------------------------------

test('更多工具：install --list 标出召回级别', async () => {
  const out = await ok(await e.run(['install', '--list'], envA()));
  const levels = Object.fromEntries(out.trim().split('\n').map((l) => l.split('\t')).map(([name, level]) => [name, level]));
  expect(levels).toEqual({ claude: 'hook', codex: 'hook', gemini: 'hook', cursor: 'rules', vscode: 'rules' });
});

/** 仓库里所有文件（.git 除外）的相对路径 → 内容。 */
function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(listFiles(dir).filter((p) => !p.startsWith('.git/')).map((p) => [p, readFileSync(join(dir, p), 'utf8')]));
}

test('更多工具：gemini / cursor / vscode 在仓库里安装后再卸载，文件逐字节还原（含原有配置与说明）', async () => {
  const r = join(e.dirs.root, 'repo-tools');
  mkdirSync(r, { recursive: true });
  git(r, 'init', '-q', '-b', 'main');
  // 已有的、格式不规范的用户配置：卸载后必须逐字节还原
  write(r, '.gemini/settings.json', '{\n    "theme":   "dark",\n    "mcpServers": { "other": { "command": "other-mcp" } }\n}\n');
  write(r, 'GEMINI.md', '# 项目说明\n\n已有的 Gemini 说明。\n');
  write(r, '.vscode/mcp.json', '{"servers":{"other":{"type":"stdio","command":"x"}},"inputs":[]}');
  write(r, '.cursor/rules/style.mdc', '---\nalwaysApply: true\n---\n用两个空格缩进。\n');
  write(r, 'src/a.ts', 'export const a = 1;\n');
  await ok(await e.run(['bind', '--project', 'game', '--profile', 'bot'], envA(), { cwd: r }));
  const before = snapshot(r);
  expect(Object.keys(before)).toContain('.matriarch.json');

  const expected: Record<string, string[]> = {
    gemini: ['.gemini/settings.json', 'GEMINI.md'],
    cursor: ['.cursor/mcp.json', '.cursor/hooks.json', '.cursor/rules/matriarch.mdc'],
    vscode: ['.vscode/mcp.json', '.github/copilot-instructions.md'],
  };
  for (const tool of ['gemini', 'cursor', 'vscode']) {
    const out = await ok(await e.run(['install', tool], envA(), { cwd: r }));
    expect(out).toContain(`召回级别 ${tool === 'gemini' ? 'hook' : 'rules'}`);
    const now = snapshot(r);
    for (const f of expected[tool]!) expect(now[f]).toContain('matriarch');
    if (tool === 'gemini') {
      const s = JSON.parse(now['.gemini/settings.json']!);
      expect(s.theme).toBe('dark');
      expect(Object.keys(s.mcpServers).sort()).toEqual(['matriarch', 'other']);
      expect(JSON.stringify(s.hooks.AfterTool)).toContain('hook gemini AfterTool');
      expect(now['GEMINI.md']).toContain('已有的 Gemini 说明。');
    }
    if (tool === 'vscode') expect(Object.keys(JSON.parse(now['.vscode/mcp.json']!).servers).sort()).toEqual(['matriarch', 'other']);
    if (tool === 'cursor') expect(now['.cursor/rules/style.mdc']).toBe(before['.cursor/rules/style.mdc']!);
    await ok(await e.run(['uninstall', tool], envA(), { cwd: r }));
    expect(snapshot(r)).toEqual(before);
  }
  // 三个一起装、再一起卸
  for (const tool of ['gemini', 'cursor', 'vscode']) await ok(await e.run(['install', tool], envA(), { cwd: r }));
  for (const tool of ['vscode', 'gemini', 'cursor']) await ok(await e.run(['uninstall', tool], envA(), { cwd: r }));
  expect(snapshot(r)).toEqual(before);
});

// ---------------------------------------------------------------------------
// 场景 6：HOME 无新增文件
// ---------------------------------------------------------------------------

test('全程没有写入 HOME：子进程的主目录仍然为空', () => {
  expect(e.homeSnapshot()).toEqual(homeBefore);
});
