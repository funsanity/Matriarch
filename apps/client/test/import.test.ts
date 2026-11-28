import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeAdapter } from '../../server/src/models/fake';
import type { ModelRequest } from '../../server/src/models/types';
import { genOutput } from '../../server/test/pipeline-helpers';
import type { TestServer } from '../../server/test/helpers';
import { collectImportCandidates } from '../src/import/sources';
import { main } from '../src/cli';
import { serverWithAgent, tempHome } from './local-helpers';

const t = tempHome('import');
let s: TestServer | null = null;
beforeEach(() => t.setup());
afterEach(() => {
  s?.stop();
  s = null;
  t.teardown();
});

function git(...args: string[]): string {
  const r = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=dev@x.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { cwd: t.repo });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}
function write(rel: string, text: string) {
  mkdirSync(join(t.repo, rel, '..'), { recursive: true });
  writeFileSync(join(t.repo, rel), text);
}
/** 3 个提交：初始、一个修复（正文带验证）、一个普通功能、再一个修复。 */
function initRepo() {
  Bun.spawnSync(['rm', '-rf', join(t.repo, '.git')]);
  git('init', '-q');
  write('src/pay.ts', 'export const total = (c: number) => c / 100;\n');
  git('add', '.');
  git('commit', '-qm', 'feat: 支付模块');
  write('src/pay.ts', 'export const total = (c: number) => Math.round(c) / 100;\n');
  git('commit', '-qam', 'fix(pay): 金额舍入误差\n\n原因：浮点累加。\n验证：bun test 支付用例全部通过。');
  write('src/ui.ts', 'export const ui = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'feat: 新增界面');
  write('src/ui.ts', 'export const ui = 2;\n');
  git('commit', '-qam', '修复界面错位问题');
}

test('收集候选：修复类提交、仓库文档（≤ 40 000 字符）、Agent 记忆目录下的 *.md', () => {
  initRepo();
  write('AGENTS.md', '# 规则\n提交前跑 bun test');
  write('CLAUDE.md', '见 AGENTS.md');
  write('docs/guide/setup.md', '安装步骤');
  write('docs/big.md', 'x'.repeat(50_000));
  write('docs/notes.txt', '不是 markdown');
  write('README.md', '根目录 README 不在导入范围');
  const mem = join(t.root, 'agent-mem');
  mkdirSync(join(mem, 'sub'), { recursive: true });
  writeFileSync(join(mem, 'MEMORY.md'), '- 支付金额统一用分');
  writeFileSync(join(mem, 'pay.md'), '金额舍入用 Math.round');
  writeFileSync(join(mem, 'other.txt'), '忽略');

  const all = collectImportCandidates(t.repo, { docs: true, git: 50, agentMemory: mem });
  const fixes = all.filter((c) => c.kind === 'fix-commit');
  expect(fixes).toHaveLength(2);
  expect(fixes.map((c) => c.commitMessages![0]!.split('\n')[0])).toEqual(['修复界面错位问题', 'fix(pay): 金额舍入误差']);
  expect(fixes[1]!.diff).toContain('+export const total = (c: number) => Math.round(c) / 100;');
  expect(fixes[1]!.diff).not.toContain('ui = 2');
  expect(fixes[1]!.commitMessages![0]).toContain('验证：bun test 支付用例全部通过。');
  expect(fixes[1]!.ref).toMatch(/^[0-9a-f]{40}$/);

  const docs = all.filter((c) => c.kind === 'doc');
  expect(docs.map((c) => c.ref).sort()).toEqual(['AGENTS.md', 'CLAUDE.md', 'docs/big.md', 'docs/guide/setup.md']);
  expect(docs.find((c) => c.ref === 'AGENTS.md')!.text).toContain('提交前跑 bun test');
  expect(docs.every((c) => c.diff === '')).toBe(true);
  expect(docs.find((c) => c.ref === 'docs/big.md')!.text.length).toBeLessThanOrEqual(40_000 + 200);

  const mems = all.filter((c) => c.kind === 'agent-memory');
  expect(mems.map((c) => c.ref).sort()).toEqual(['MEMORY.md', 'pay.md']);

  expect(collectImportCandidates(t.repo, { docs: false, git: 1 }).map((c) => c.kind)).toEqual(['fix-commit']);
  expect(collectImportCandidates(t.repo, { docs: true }).every((c) => c.kind === 'doc')).toBe(true);
});

/** 生成：文档没有验证依据 → 验证为空；修复提交 → 引用 diff 里的 src/pay.ts。 */
function installImportModels(server: TestServer, reviewScore = 90) {
  const gen = new FakeAdapter([(req: ModelRequest) => {
    if (req.user.includes('fix(pay)')) return JSON.stringify(genOutput({ title: '支付金额舍入误差', path: 'src/pay.ts' }));
    if (req.user.includes('修复界面错位问题')) return JSON.stringify(genOutput({ title: '界面错位', path: 'src/ui.ts' }));
    return JSON.stringify(genOutput({ title: '文档规则', path: 'AGENTS.md', verification: '' }));
  }]);
  const rev = new FakeAdapter([() => JSON.stringify({ score: reviewScore, solved: true, verified: true, type: '项目知识', comments: '好', triggersOk: true })]);
  server.deps.models = { has: () => true, get: (role) => (role === 'generator' ? gen : rev) };
  return { gen, rev };
}

function ioWith(confirm?: (q: string) => Promise<boolean>) {
  const out: string[] = [];
  return { out, io: { cwd: t.repo, out: (x: string) => out.push(x), err: (x: string) => out.push(x), ...(confirm ? { confirm } : {}) } };
}

test('--dry-run 只打印候选与预计调用次数，不请求服务端', async () => {
  initRepo();
  write('AGENTS.md', '# 规则');
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const m = installImportModels(ctx.s);
  const { out, io } = ioWith(async () => { throw new Error('dry-run 不应询问'); });
  expect(await main(['import', '--dry-run'], io)).toBe(0);
  const all = out.join('\n');
  expect(all).toContain('共 3 个候选，预计模型调用 ≤ 6 次');
  expect(all).toContain('AGENTS.md');
  expect(m.gen.requests).toHaveLength(0);
  expect((await ctx.admin.get(`/capture/quota?project=${ctx.projectId}`)).body.used).toBe(0);
});

test('不加 --yes 时先询问；回答否则不导入', async () => {
  initRepo();
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const m = installImportModels(ctx.s);
  const asked: string[] = [];
  const { out, io } = ioWith(async (q) => { asked.push(q); return false; });
  expect(await main(['import', '--git', '5'], io)).toBe(0);
  expect(asked).toHaveLength(1);
  expect(out.join('\n')).toContain('共 2 个候选，预计模型调用 ≤ 4 次');
  expect(out.join('\n')).toContain('已取消');
  expect(m.gen.requests).toHaveLength(0);
});

test('导入带验证说明的修复提交 → 待批准记忆，来源 import；文档没有验证依据 → 不值得，不入库；汇总分类计数', async () => {
  initRepo();
  write('AGENTS.md', '# 规则\n提交前跑 bun test');
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const m = installImportModels(ctx.s);
  const { out, io } = ioWith(async () => true);
  expect(await main(['import'], io)).toBe(0);
  const all = out.join('\n');
  expect(all).toContain('共 3 个候选，预计模型调用 ≤ 6 次');
  expect(all).toContain('入库待批准 2、直接生效 0、不值得 1、退回 0、失败 0');
  // 生成 AI 收到了 Agent 自述（文档原文）与提交说明
  expect(m.gen.requests.some((r) => r.user.includes('提交前跑 bun test'))).toBe(true);
  expect(m.gen.requests.some((r) => r.user.includes('验证：bun test 支付用例全部通过。'))).toBe(true);

  const rows = ctx.s.db.query('select title, status, source from memories').all() as { title: string; status: string; source: string }[];
  expect(rows.map((r) => r.title).sort()).toEqual(['支付金额舍入误差', '界面错位']);
  expect(rows.every((r) => r.status === 'pending')).toBe(true);
  const src = JSON.parse(rows.find((r) => r.title === '支付金额舍入误差')!.source);
  expect(src.kind).toBe('import');
  expect(src.ref).toMatch(/^[0-9a-f]{40}$/);
});

test('--yes 不询问；审查不足 85 分 → 退回计数', async () => {
  initRepo();
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  installImportModels(ctx.s, 60);
  const { out, io } = ioWith(async () => { throw new Error('--yes 不应询问'); });
  expect(await main(['import', '--git', '50', '--yes'], io)).toBe(0);
  expect(out.join('\n')).toContain('入库待批准 0、直接生效 0、不值得 0、退回 2、失败 0');
});

test('服务端：/capture 与 /drafts 接受 source.kind = import', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  installImportModels(ctx.s);
  const { api } = await import('../../server/test/helpers');
  const bot = api(ctx.s, ctx.binding.profile.token);
  const body = { projectId: ctx.projectId, source: { kind: 'import', ref: 'AGENTS.md' }, tool: null, diff: '', agentSummary: 'AGENTS.md\n规则' };
  expect((await bot.post('/drafts', body)).status).toBe(200);
  expect((await bot.post('/capture', body)).body.kind).toBe('not-worth');
});
