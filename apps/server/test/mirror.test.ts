import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Actor } from '../src/audit/log';
import { createProject } from '../src/catalog/projects';
import { createType, deleteType, getTypeByName } from '../src/catalog/types';
import { openDb } from '../src/db/index';
import { seed } from '../src/db/seed';
import { insertMemory, purgeRecycled, setStatus, updateMemory, type NewMemory } from '../src/memories/store';
import { mirrorPath, renderMemory } from '../src/mirror/render';
import { gitEnv, runGit } from '../src/mirror/git';
import { enqueueMirror } from '../src/mirror/queue';
import { drainMirror, enableMirror, mirrorStatus, mirrorWorkspaceDir, resyncMirror, validateMirrorConfig, wireMirror, type MirrorDeps } from '../src/mirror/service';

const TEMP = join(import.meta.dir, '../../../temp');
let dir: string;
let db: Database;
let deps: MirrorDeps;
let projectId: string;
let adminId: string;
let admin: Actor;
let alice: { id: string; actor: Actor };

beforeEach(() => {
  mkdirSync(TEMP, { recursive: true });
  dir = mkdtempSync(join(TEMP, 'mirror-test-'));
  db = openDb(':memory:');
  seed(db);
  projectId = createProject(db, { code: 'game', name: '游戏' }, new Date()).id;
  adminId = (db.query("select id from members where name = 'admin'").get() as any).id;
  admin = { kind: 'human', memberId: adminId };
  const aliceId = 'alice-id';
  db.run("insert into members(id, name, kind, created_at) values (?, 'Alice', 'human', ?)", [aliceId, new Date().toISOString()]);
  alice = { id: aliceId, actor: { kind: 'human', memberId: aliceId } };
  deps = { db, now: () => new Date(), dir: join(dir, 'mirrors') };
  wireMirror(db);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function mem(o: Partial<NewMemory> = {}): NewMemory {
  return {
    projectId,
    typeId: getTypeByName(db, '项目知识')!.id,
    languageIds: [],
    tags: ['ui'],
    title: '刘海屏下顶栏按钮被遮挡',
    summary: '顶栏根节点挂 SafeArea 组件',
    body: { problem: '按钮被遮挡', cause: '未挂 SafeArea', attempts: '① 调偏移 → 无效', solution: '挂 SafeArea', verification: 'iPhone 14 真机通过', limits: '' },
    triggers: { files: ['assets/ui/TopBar.ts'], errorSignatures: [], keywords: ['SafeArea'] },
    appliesTo: [],
    status: 'active',
    authorId: adminId,
    tool: 'claude-code',
    source: { kind: 'web', ref: 'abc123' },
    evidence: [{ path: 'assets/ui/TopBar.ts' }],
    review: { score: 90, comments: 'ok', model: 'fake' },
    threadId: null,
    mergedInto: null,
    approvedBy: null,
    expiresAt: null,
    ...o,
  };
}

const ws = () => join(deps.dir, `${projectId}.git`);
const env = () => gitEnv(join(dir, 'home'));
async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await runGit(cwd, args, env());
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}
async function log(cwd: string, ref = 'HEAD'): Promise<string[]> {
  const out = await git(cwd, 'log', '--format=%an|%ae|%s', ref);
  return out ? out.split('\n') : [];
}
async function files(cwd: string): Promise<string[]> {
  const out = await git(cwd, 'ls-tree', '-r', '--name-only', 'HEAD');
  return out ? out.split('\n').sort() : [];
}
const typeDir = () => '项目知识';

test('renderMemory：front-matter 含 id、类型、状态、作者、版本、标签、适用版本、证据、规则；正文按六段', () => {
  const m = insertMemory(db, mem({ appliesTo: [{ pkg: 'cocos', range: '3.7.x' }], checkRule: { kind: 'regex', pattern: 'foo\\(', files: ['**/*.ts'], message: '别用 foo' } }), admin);
  const md = renderMemory(m, { typeName: '项目知识', authorName: 'admin' });
  for (const s of [`id: "${m.id}"`, 'type: "项目知识"', 'status: "active"', 'author: "admin"', 'version: 1', 'tags: ["ui"]', '"pkg":"cocos"', '"path":"assets/ui/TopBar.ts"', '"pattern":"foo\\\\("']) {
    expect(md).toContain(s);
  }
  expect(md.startsWith('---\n')).toBe(true);
  for (const h of ['## 问题', '## 原因', '## 试错', '## 解决', '## 验证']) expect(md).toContain(h);
  expect(md).toContain('# 刘海屏下顶栏按钮被遮挡');
  expect(mirrorPath(m, '项目知识')).toBe(`项目知识/${m.id}.md`);
  expect(mirrorPath(m, '../a/b')).toBe(`.._a_b/${m.id}.md`.replace(/^\.+/, '_'));
});

test('gitEnv 固定隔离全局 / 系统配置，不交互', () => {
  const e = gitEnv('/x/home');
  expect(e.GIT_CONFIG_NOSYSTEM).toBe('1');
  expect(e.GIT_TERMINAL_PROMPT).toBe('0');
  expect(e.HOME).toBe('/x/home');
  expect(e.GIT_CONFIG_GLOBAL).toBe(process.platform === 'win32' ? 'NUL' : '/dev/null');
});

test('本地镜像：待审核不出现；生效一个提交、作者为批准者；更新新提交；删除到回收站移除文件', async () => {
  enableMirror(db, projectId, { mode: 'local', url: null, branch: 'main' }, admin);
  expect(await drainMirror(deps)).toBe(0); // 没有可导出的记忆：不产生空提交
  const m = insertMemory(db, mem({ status: 'pending' }), { kind: 'system-ai', role: 'generator' });
  expect(await drainMirror(deps)).toBe(0);
  setStatus(db, m.id, 'active', alice.actor, new Date(), { action: 'approve', approvedBy: alice.id });
  expect(mirrorStatus(db, projectId).pending).toBeGreaterThan(0);
  expect(await drainMirror(deps)).toBe(1);
  expect(await log(ws())).toEqual([expect.stringMatching(new RegExp(`^Alice\\|alice-id@matriarch\\.local\\|`))]);
  expect(await files(ws())).toEqual([`${typeDir()}/${m.id}.md`]);
  const st = mirrorStatus(db, projectId);
  expect(st).toMatchObject({ mode: 'local', pending: 0, lastError: null });
  expect(st.lastCommit).toBe(await git(ws(), 'rev-parse', 'HEAD'));

  updateMemory(db, m.id, { summary: '改过的摘要' }, 1, { kind: 'system-ai', role: 'curator' });
  expect(await drainMirror(deps)).toBe(1);
  const l = await log(ws());
  expect(l.length).toBe(2);
  expect(l[0]).toMatch(/^Matriarch curator AI\|curator@matriarch\.local\|/);
  expect(readFileSync(join(ws(), `${typeDir()}/${m.id}.md`), 'utf8')).toContain('改过的摘要');

  setStatus(db, m.id, 'recycled', admin, new Date(), { action: 'delete' });
  expect(await drainMirror(deps)).toBe(1);
  expect((await log(ws())).length).toBe(3);
  expect(await files(ws())).toEqual([]);
});

test('pending / merged / recycled 永不出现在镜像；expired 出现', async () => {
  enableMirror(db, projectId, { mode: 'local', url: null, branch: 'main' }, admin);
  const keep = insertMemory(db, mem({ title: 'keep' }), admin);
  const gone = insertMemory(db, mem({ title: 'gone' }), admin);
  const exp = insertMemory(db, mem({ title: 'exp' }), admin);
  insertMemory(db, mem({ title: 'pending', status: 'pending' }), admin);
  await drainMirror(deps);
  setStatus(db, gone.id, 'merged', admin, new Date(), { mergedInto: keep.id });
  setStatus(db, exp.id, 'expired', { kind: 'system-ai', role: 'type-policy' }, new Date(), { action: 'expire' });
  const rec = insertMemory(db, mem({ title: 'rec' }), admin);
  setStatus(db, rec.id, 'recycled', admin);
  await drainMirror(deps);
  expect(await files(ws())).toEqual([`${typeDir()}/${exp.id}.md`, `${typeDir()}/${keep.id}.md`].sort());
  expect(readFileSync(join(ws(), `${typeDir()}/${exp.id}.md`), 'utf8')).toContain('status: "expired"');
  // 退回待审核（例如撤销批准）也从镜像移除
  setStatus(db, keep.id, 'pending', admin, new Date(), { action: 'undo' });
  await drainMirror(deps);
  expect(await files(ws())).toEqual([`${typeDir()}/${exp.id}.md`]);
});

test('镜像关闭的项目不入队；开启时全量导出一个提交，重复开启无空提交；关后再开一次补齐', async () => {
  const a = insertMemory(db, mem({ title: 'A' }), admin);
  const b = insertMemory(db, mem({ title: 'B', status: 'expired' }), admin);
  insertMemory(db, mem({ title: 'P', status: 'pending' }), admin);
  expect(mirrorStatus(db, projectId)).toMatchObject({ mode: 'off', pending: 0, lastCommit: null });

  enableMirror(db, projectId, { mode: 'local', url: null, branch: 'main' }, alice.actor);
  expect(await drainMirror(deps)).toBe(1);
  expect(await log(ws())).toEqual([expect.stringMatching(/^Alice\|/)]);
  expect(await files(ws())).toEqual([`${typeDir()}/${a.id}.md`, `${typeDir()}/${b.id}.md`].sort());

  enableMirror(db, projectId, { mode: 'local', url: null, branch: 'main' }, alice.actor);
  expect(await drainMirror(deps)).toBe(0);
  expect((await log(ws())).length).toBe(1);

  enableMirror(db, projectId, { mode: 'off', url: null, branch: 'main' }, admin);
  const c = insertMemory(db, mem({ title: 'C' }), admin);
  setStatus(db, a.id, 'recycled', admin);
  expect(mirrorStatus(db, projectId).pending).toBe(0);
  expect(await drainMirror(deps)).toBe(0);
  expect((await log(ws())).length).toBe(1);

  enableMirror(db, projectId, { mode: 'local', url: null, branch: 'main' }, admin);
  expect(await drainMirror(deps)).toBe(1);
  expect((await log(ws())).length).toBe(2);
  expect(await files(ws())).toEqual([`${typeDir()}/${b.id}.md`, `${typeDir()}/${c.id}.md`].sort());
});

test('远程镜像：推送到 file:// 远程；远程被人推了提交 → 拒绝推送、mirror-failed 事件、lastError、本地提交保留；之后仍不 fetch 不强推', async () => {
  const remote = join(dir, 'remote.git');
  await git(dir, 'init', '--bare', '-b', 'main', remote);
  const url = `file://${remote}`;
  const m = insertMemory(db, mem({ title: '首条' }), admin);
  enableMirror(db, projectId, { mode: 'remote', url, branch: 'main' }, admin);
  expect(await drainMirror(deps)).toBe(1);
  expect((await log(remote, 'main')).length).toBe(1);
  expect(mirrorStatus(db, projectId).lastPushAt).not.toBeNull();

  // 有人往镜像推了一个提交
  const other = join(dir, 'other');
  await git(dir, 'clone', '-q', url, other);
  writeFileSync(join(other, 'hack.md'), '手改\n');
  await git(other, 'add', '-A');
  await runGit(other, ['-c', 'user.name=Mallory', '-c', 'user.email=m@x', 'commit', '-qm', 'manual edit'], env());
  await git(other, 'push', '-q', 'origin', 'HEAD:main');
  const foreign = await git(other, 'rev-parse', 'HEAD');

  updateMemory(db, m.id, { summary: '第二版' }, 1, admin);
  expect(await drainMirror(deps)).toBe(1);
  const st = mirrorStatus(db, projectId);
  expect(st.lastError).toBeTruthy();
  expect(st.pending).toBe(0);
  const events = db.query("select * from events where type = 'mirror-failed' and project_id = ? and status = 'open'").all(projectId) as any[];
  expect(events.length).toBe(1);
  // 本地两个提交都在，远程仍是别人的提交（没有被强推覆盖）
  expect((await log(ws())).length).toBe(2);
  expect(await git(remote, 'rev-parse', 'main')).toBe(foreign);

  // 下一次变更：仍不 fetch / merge；事件按项目去重
  updateMemory(db, m.id, { summary: '第三版' }, 2, admin);
  expect(await drainMirror(deps)).toBe(1);
  const local = await log(ws());
  expect(local.length).toBe(3);
  expect(local.some((l) => l.includes('manual edit') || l.startsWith('Mallory'))).toBe(false);
  expect((await runGit(ws(), ['cat-file', '-e', foreign], env())).code).not.toBe(0);
  expect(existsSync(join(ws(), 'hack.md'))).toBe(false);
  expect(await git(remote, 'rev-parse', 'main')).toBe(foreign);
  expect((db.query("select count(*) n from events where type = 'mirror-failed' and status = 'open'").get() as any).n).toBe(1);
  expect(mirrorStatus(db, projectId).lastError).toBeTruthy();
});

test('远程推送失败后修好远程，下次重试推送成功并清除 lastError、关闭事件', async () => {
  const remote = join(dir, 'remote.git');
  const url = `file://${remote}`;
  insertMemory(db, mem(), admin);
  enableMirror(db, projectId, { mode: 'remote', url, branch: 'main' }, admin);
  // 远程不存在 → 推送失败
  expect(await drainMirror(deps)).toBe(1);
  expect(mirrorStatus(db, projectId).lastError).toBeTruthy();
  await git(dir, 'init', '--bare', '-b', 'main', remote);
  // 每小时重试：没有新变更也会补推
  expect(await drainMirror(deps)).toBe(0);
  expect(mirrorStatus(db, projectId).lastError).toBeNull();
  expect((await log(remote, 'main')).length).toBe(1);
  expect((db.query("select count(*) n from events where type = 'mirror-failed' and status = 'open'").get() as any).n).toBe(0);
});

test('URL 带凭据一律拒绝（422）；远程模式必须有 URL；常见无凭据写法可用', () => {
  for (const url of ['https://user:pass@github.com/a/b.git', 'https://ghp_abcdef123@github.com/a/b.git', 'ssh://git:secret@host/x.git', 'https://github.com/a/b.git?access_token=xyz']) {
    expect(() => validateMirrorConfig({ mode: 'remote', url, branch: 'main' })).toThrow(expect.objectContaining({ status: 422 }));
  }
  expect(() => validateMirrorConfig({ mode: 'remote', url: null, branch: 'main' })).toThrow(expect.objectContaining({ status: 422 }));
  expect(() => validateMirrorConfig({ mode: 'local', url: null, branch: '../x' })).toThrow(expect.objectContaining({ status: 422 }));
  for (const url of ['https://github.com/a/b.git', 'git@github.com:a/b.git', 'ssh://git@host/x.git', 'file:///srv/mirror.git']) {
    expect(validateMirrorConfig({ mode: 'remote', url, branch: 'main' }).url).toBe(url);
  }
  expect(validateMirrorConfig({ mode: 'local', url: 'https://x/y.git', branch: 'main' }).url).toBeNull();
});

test('队列每项目串行：并发 drain 不重复提交、不报错', async () => {
  enableMirror(db, projectId, { mode: 'local', url: null, branch: 'main' }, admin);
  await drainMirror(deps);
  for (let i = 0; i < 5; i++) insertMemory(db, mem({ title: `M${i}` }), admin);
  const [x, y, z] = await Promise.all([drainMirror(deps), drainMirror(deps), drainMirror(deps)]);
  expect(x + y + z).toBe(5);
  expect((await log(ws())).length).toBe(5);
  expect(mirrorStatus(db, projectId)).toMatchObject({ pending: 0, lastError: null });
});

test('enqueueMirror 对未开启镜像的项目不入队', () => {
  const m = insertMemory(db, mem(), admin);
  expect(enqueueMirror(db, m.id, 'upsert', admin)).toBe(false);
  enableMirror(db, projectId, { mode: 'local', url: null, branch: 'main' }, admin);
  expect(enqueueMirror(db, m.id, 'upsert', admin)).toBe(true);
});

test('工作区里被人手放的文件不会被提交进镜像（只提交记忆文件）', async () => {
  enableMirror(db, projectId, { mode: 'local', url: null, branch: 'main' }, admin);
  insertMemory(db, mem(), admin);
  await drainMirror(deps);
  writeFileSync(join(ws(), 'hack.txt'), 'x\n');
  writeFileSync(join(ws(), 'hack.md'), 'x\n');
  const m = insertMemory(db, mem({ title: '另一条' }), admin);
  expect(await drainMirror(deps)).toBe(1);
  expect((await files(ws())).filter((f) => f.startsWith('hack'))).toEqual([]);
  expect(await files(ws())).toContain(`${typeDir()}/${m.id}.md`);
});

// ---------- F5：每个队列项按入队时的版本渲染，作者与内容一一对应 ----------

async function show(cwd: string, ref: string, rel: string): Promise<string> {
  return git(cwd, 'show', `${ref}:${rel}`);
}
const authors = async (cwd: string) => (await log(cwd)).map((x) => x.split('|')[0]);

test('F5：人改 → AI 改 → 一次 drain：两个提交，作者分别是人和 AI，第一个提交只含人的改动', async () => {
  enableMirror(db, projectId, { mode: 'local', url: null, branch: 'main' }, admin);
  const m = insertMemory(db, mem({ summary: '原摘要' }), admin);
  expect(await drainMirror(deps)).toBe(1);
  const rel = `${typeDir()}/${m.id}.md`;

  updateMemory(db, m.id, { summary: '人改的摘要' }, 1, alice.actor);
  updateMemory(db, m.id, { title: 'AI 改的标题' }, 2, { kind: 'system-ai', role: 'curator' });
  expect(await drainMirror(deps)).toBe(2);
  const l = await log(ws());
  expect(l.length).toBe(3);
  expect(l[1]).toMatch(/^Alice\|alice-id@matriarch\.local\|/);
  expect(l[0]).toMatch(/^Matriarch curator AI\|curator@matriarch\.local\|/);
  const human = await show(ws(), 'HEAD~1', rel);
  expect(human).toContain('人改的摘要');
  expect(human).not.toContain('AI 改的标题');
  expect(human).toContain('version: 2');
  const ai = await show(ws(), 'HEAD', rel);
  expect(ai).toContain('AI 改的标题');
  expect(ai).toContain('version: 3');
});

test('F5：人改 → AI 设为过期 / 合并：人的提交仍是 active 且含改动，状态变更各自单独提交', async () => {
  enableMirror(db, projectId, { mode: 'local', url: null, branch: 'main' }, admin);
  const a = insertMemory(db, mem({ title: 'A' }), admin);
  const b = insertMemory(db, mem({ title: 'B' }), admin);
  await drainMirror(deps);
  updateMemory(db, a.id, { summary: '人改 A' }, 1, alice.actor);
  setStatus(db, a.id, 'expired', { kind: 'system-ai', role: 'type-policy' }, new Date(), { action: 'expire' });
  updateMemory(db, b.id, { summary: '人改 B' }, 1, alice.actor);
  setStatus(db, b.id, 'merged', { kind: 'system-ai', role: 'curator' }, new Date(), { mergedInto: a.id });
  expect(await drainMirror(deps)).toBe(4);
  expect((await authors(ws())).slice(0, 4)).toEqual(['Matriarch curator AI', 'Alice', 'Matriarch type-policy AI', 'Alice']);
  const relA = `${typeDir()}/${a.id}.md`;
  const relB = `${typeDir()}/${b.id}.md`;
  const aHuman = await show(ws(), 'HEAD~3', relA);
  expect(aHuman).toContain('人改 A');
  expect(aHuman).toContain('status: "active"');
  expect(await show(ws(), 'HEAD~2', relA)).toContain('status: "expired"');
  expect(await show(ws(), 'HEAD~1', relB)).toContain('人改 B');
  expect(await files(ws())).toEqual([relA]);
});

test('F5：全量导出排在人改之前时，全量提交按入队时状态，不提前包含之后的改动', async () => {
  const m = insertMemory(db, mem({ summary: '原摘要' }), admin);
  enableMirror(db, projectId, { mode: 'local', url: null, branch: 'main' }, admin);
  updateMemory(db, m.id, { summary: '人改的摘要' }, 1, alice.actor);
  expect(await drainMirror(deps)).toBe(2);
  expect(await authors(ws())).toEqual(['Alice', 'admin']);
  const rel = `${typeDir()}/${m.id}.md`;
  expect(await show(ws(), 'HEAD~1', rel)).toContain('原摘要');
  expect(await show(ws(), 'HEAD', rel)).toContain('人改的摘要');
});

test('F5：按版本渲染时，类型已删除迁移（不升版本）用当前类型；版本已被彻底删除的项跳过，由删除项移除文件', async () => {
  enableMirror(db, projectId, { mode: 'local', url: null, branch: 'main' }, admin);
  const old = createType(db, { name: '临时类型', approval: 'auto' });
  const a = insertMemory(db, mem({ title: 'A', typeId: old.id }), admin);
  const b = insertMemory(db, mem({ title: 'B' }), admin);
  updateMemory(db, a.id, { summary: '人改 A' }, 1, alice.actor);
  deleteType(db, old.id, getTypeByName(db, '项目知识')!.id);
  updateMemory(db, b.id, { summary: '人改 B' }, 1, alice.actor);
  setStatus(db, b.id, 'recycled', admin, new Date(), { action: 'delete' });
  purgeRecycled(db, projectId);
  await drainMirror(deps);
  expect(await files(ws())).toEqual([`${typeDir()}/${a.id}.md`]);
  expect(readFileSync(join(ws(), `${typeDir()}/${a.id}.md`), 'utf8')).toContain('人改 A');
  expect([...(await git(ws(), 'log', '--format=', '--name-only')).split('\n')].some((p) => p.startsWith(old.id))).toBe(false);
  expect(mirrorStatus(db, projectId)).toMatchObject({ pending: 0, lastError: null });
});

// ---------- F6：工作区按项目 id，大小写不同的项目代码互不影响 ----------

test('F6：项目 Game 与 game 各自镜像，工作区按项目 id 命名，互不覆盖', async () => {
  const bigId = createProject(db, { code: 'Game', name: '大写游戏' }, new Date()).id;
  expect(mirrorWorkspaceDir(deps.dir, { id: projectId })).toBe(join(deps.dir, `${projectId}.git`));
  expect(mirrorWorkspaceDir(deps.dir, { id: bigId })).toBe(join(deps.dir, `${bigId}.git`));
  const small = insertMemory(db, mem({ title: 'small' }), admin);
  const big = insertMemory(db, mem({ title: 'big', projectId: bigId }), admin);
  enableMirror(db, projectId, { mode: 'local', url: null, branch: 'main' }, admin);
  enableMirror(db, bigId, { mode: 'local', url: null, branch: 'main' }, admin);
  expect(await drainMirror(deps)).toBe(2);
  resyncMirror(db, projectId, admin);
  resyncMirror(db, bigId, admin);
  expect(await drainMirror(deps)).toBe(0);
  const bigWs = mirrorWorkspaceDir(deps.dir, { id: bigId });
  expect(await files(ws())).toEqual([`${typeDir()}/${small.id}.md`]);
  expect(await files(bigWs)).toEqual([`${typeDir()}/${big.id}.md`]);
  expect((await log(ws())).length).toBe(1);
  expect((await log(bigWs)).length).toBe(1);
});

// ---------- M4：Windows 保留名 ----------

test('M4：类型名是 Windows 保留名（CON、nul.txt、COM1、LPT9 等）时目录名加前缀', () => {
  const m = { id: 'X' };
  for (const n of ['CON', 'con', 'PRN', 'AUX', 'NUL', 'nul.txt', 'COM1', 'com9.md', 'LPT1', 'lpt9', 'Aux.tar.gz']) {
    expect(mirrorPath(m, n)).toBe(`_${n}/X.md`);
  }
  for (const n of ['CONSOLE', 'COM10', 'COM0', 'LPT', '项目知识', 'Con1']) expect(mirrorPath(m, n)).toBe(`${n}/X.md`);
  // 结尾的点和空格在 Windows 上会被吞掉（abc. 与 abc 会撞到同一目录）
  expect(mirrorPath(m, 'abc.')).toBe('abc_/X.md');
});

test('M4：类型名为 CON 的记忆照常写入镜像，不卡住队列', async () => {
  const m = insertMemory(db, mem(), admin);
  db.run("update memory_types set name = 'CON' where id = ?", [m.typeId]);
  enableMirror(db, projectId, { mode: 'local', url: null, branch: 'main' }, admin);
  updateMemory(db, m.id, { summary: '第二版' }, 1, admin);
  expect(await drainMirror(deps)).toBe(2);
  expect(await files(ws())).toEqual([`_CON/${m.id}.md`]);
  expect(mirrorStatus(db, projectId)).toMatchObject({ pending: 0, lastError: null });
});
