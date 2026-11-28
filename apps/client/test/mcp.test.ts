import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { insertMemory } from '../../server/src/memories/store';
import { newMemory, type TestServer } from '../../server/test/helpers';
import { Api } from '../src/api/client';
import { flushQueue, queuedCount } from '../src/local/queue';
import { createMcpServer } from '../src/mcp/server';
import { serverWithAgent, tempHome } from './local-helpers';

const t = tempHome('mcp');
let s: TestServer | null = null;
let client: Client | null = null;
beforeEach(() => t.setup());
afterEach(async () => {
  await client?.close();
  client = null;
  s?.stop();
  s = null;
  t.teardown();
});
const sys = { kind: 'system-ai', role: 'reviewer' } as const;

async function connect(binding: any) {
  const server = await createMcpServer(binding, { timeoutMs: 800, sessionKey: 'sess-test', tool: 'claude-code' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
const text = (r: any) => (r.content as { type: string; text: string }[]).map((c) => c.text).join('\n');

test('成员档案的工具列表不含 list_events；维护者含', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const c1 = await connect(ctx.binding);
  const names = (await c1.listTools()).tools.map((x) => x.name);
  expect(names).toContain('search_memory');
  expect(names).toContain('capture_memory');
  expect(names).not.toContain('list_events');
  expect(names).not.toContain('admin_members');
  await c1.close();
  await ctx.admin.put(`/projects/${ctx.projectId}/roles`, { roles: [{ memberId: ctx.humanId, role: 'maintainer' }] });
  const c2 = await connect(ctx.binding);
  const names2 = (await c2.listTools()).tools.map((x) => x.name);
  expect(names2).toContain('list_events');
  expect(names2).toContain('merge_memories');
  expect(names2).not.toContain('admin_members');
});

test('MCP 始终以 Agent 身份连接：绑定的是人类档案时只提供设置说明', async () => {
  const c = await connect({ repoRoot: t.repo, project: 'game', profile: { name: 'me', server: 'http://127.0.0.1:9', kind: 'human', memberId: 'U1', token: 'x' } });
  const names = (await c.listTools()).tools.map((x) => x.name);
  expect(names).toEqual(['matriarch_setup']);
  expect(text(await c.callTool({ name: 'matriarch_setup', arguments: {} }))).toContain('Agent');
});

test('get_memory：公共知识库或其他项目的记忆不按本仓库核对证据', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const pub = (ctx.s.db.query("select id from projects where code = 'public'").get() as { id: string }).id;
  const m = insertMemory(ctx.s.db, newMemory(ctx.s, pub, { title: '公共经验', evidence: [{ path: 'lib/Elsewhere.ts' }] }), sys);
  ctx.s.db.run('update memories set created_at = ? where id = ?', [new Date(Date.now() - 30 * 86400_000).toISOString(), m.id]);
  const before = queuedCount();
  const c = await connect(ctx.binding);
  const out = text(await c.callTool({ name: 'get_memory', arguments: { id: m.id } }));
  expect(out).toContain('公共经验');
  expect(out).not.toContain('证据已失效');
  expect(out).not.toContain('证据待合并');
  expect(queuedCount() - before).toBe(1); // 只有读取记录，没有 evidence-invalid 事件
});

test('令牌失效（401）时 search_memory / get_memory 回退到本地缓存，并提示重新生成令牌', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const m = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId), sys);
  const good = await connect(ctx.binding);
  await good.callTool({ name: 'get_memory', arguments: { id: m.id } }); // 填充本地缓存
  await good.close();
  const bad = await connect({ ...ctx.binding, profile: { ...ctx.binding.profile, token: 'revoked-token' } });
  const found = text(await bad.callTool({ name: 'search_memory', arguments: { query: '刘海' } }));
  expect(found).toContain(m.id);
  expect(found).toContain('令牌');
  const got = text(await bad.callTool({ name: 'get_memory', arguments: { id: m.id } }));
  expect(got).toContain('挂 SafeArea');
  expect(got).toContain('令牌');
});

test('search_memory 返回摘要并把读取记录放进队列；服务端停掉后返回离线结果', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const m = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId), sys);
  const c = await connect(ctx.binding);
  const before = queuedCount();
  const r = await c.callTool({ name: 'search_memory', arguments: { query: '刘海' } });
  expect(text(r)).toContain(m.id);
  expect(text(r)).toContain('刘海屏下顶栏按钮被遮挡');
  expect(queuedCount()).toBe(before + 1);
  await c.callTool({ name: 'search_memory', arguments: { query: 'SafeArea' } });
  expect(queuedCount()).toBe(before + 2);
  s.stop();
  s = null;
  const off = await c.callTool({ name: 'search_memory', arguments: { query: '刘海' } });
  expect(text(off)).toContain('离线');
  expect(text(off)).toContain(m.id);
});

test('search_memory 的 types / languages 过滤生效（按名称）', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const id = (table: string, name: string) => (ctx.s.db.query(`select id from ${table} where name = ?`).get(name) as { id: string }).id;
  const k = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { title: '刘海屏 项目知识', languageIds: [id('languages', 'TypeScript')] }), sys);
  const std = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { title: '刘海屏 团队标准', typeId: id('memory_types', '团队标准') }), sys);
  const c = await connect(ctx.binding);
  const byType = text(await c.callTool({ name: 'search_memory', arguments: { query: '刘海屏', types: ['团队标准'] } }));
  expect(byType).toContain(std.id);
  expect(byType).not.toContain(k.id);
  const byLang = text(await c.callTool({ name: 'search_memory', arguments: { query: '刘海屏', languages: ['TypeScript'] } }));
  expect(byLang).toContain(k.id);
  expect(byLang).not.toContain(std.id);
  s.stop();
  s = null;
  const off = text(await c.callTool({ name: 'search_memory', arguments: { query: '刘海屏', types: ['团队标准'] } }));
  expect(off).toContain('离线时未按类型 / 语言过滤');
});

test('capture_memory：range 里以 - 开头的 ref 被拒绝', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const c = await connect(ctx.binding);
  const r = await c.callTool({ name: 'capture_memory', arguments: { summary_of_attempts: 'x', diff_scope: 'range', range: '--all..HEAD' } });
  expect(r.isError).toBe(true);
  expect(text(r)).toContain('--all');
});

test('get_memory：第 9 次返回额度提示；证据文件被删时返回标注并产生事件', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  mkdirSync(join(t.repo, 'assets/ui'), { recursive: true });
  writeFileSync(join(t.repo, 'assets/ui/TopBar.ts'), 'x');
  const ok = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId), sys);
  const gone = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { title: '旧证据', evidence: [{ path: 'src/Removed.ts' }] }), sys);
  ctx.s.db.run('update memories set created_at = ? where id = ?', [new Date(Date.now() - 30 * 86400_000).toISOString(), gone.id]);
  const c = await connect(ctx.binding);
  const first = text(await c.callTool({ name: 'get_memory', arguments: { id: ok.id } }));
  expect(first).toContain('挂 SafeArea');
  expect(first).not.toContain('证据已失效');
  const bad = text(await c.callTool({ name: 'get_memory', arguments: { id: gone.id } }));
  expect(bad).toContain('证据已失效，谨慎使用');
  await flushQueue(new Api(ctx.binding.profile));
  expect(ctx.s.db.query("select * from events where type = 'evidence-invalid' and memory_id = ?").get(gone.id)).toBeTruthy();
  for (let i = 0; i < 6; i++) await c.callTool({ name: 'get_memory', arguments: { id: ok.id } });
  const ninth = text(await c.callTool({ name: 'get_memory', arguments: { id: ok.id } }));
  expect(ninth).toContain('额度');
  expect(ninth).not.toContain('挂 SafeArea');
});

test('feedback / favorite / save_personal_memory / capture_memory', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const m = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId), sys);
  const c = await connect(ctx.binding);
  expect(text(await c.callTool({ name: 'feedback_memory', arguments: { id: m.id, value: 'useful' } }))).toContain('已记录');
  await c.callTool({ name: 'favorite_memory', arguments: { id: m.id, on: true } });
  expect(text(await c.callTool({ name: 'list_favorites', arguments: {} }))).toContain(m.id);
  const saved = text(await c.callTool({ name: 'save_personal_memory', arguments: { title: '本地经验', summary: '只给自己看', body: '正文' } }));
  expect(saved).toContain('个人记忆');
  expect(text(await c.callTool({ name: 'search_memory', arguments: { query: '本地经验' } }))).toContain('个人记忆');
  const cap = await c.callTool({ name: 'capture_memory', arguments: { summary_of_attempts: '试了很多', diff_scope: 'uncommitted' } });
  expect(text(cap)).toMatch(/没有改动|模型|未配置|不可用/);
});

test('capture_memory 等待真实模型（超过会话默认超时）也能拿到服务端结果', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  const { genOutput } = await import('../../server/test/pipeline-helpers');
  const slow = (out: unknown) => ({ label: 'slow', complete: async () => { await Bun.sleep(1200); return JSON.stringify(out); } });
  const gen = slow(genOutput({ path: 'src/a.ts' }));
  const rev = slow({ score: 92, solved: true, verified: true, type: '', comments: '好' });
  ctx.s.deps.models = { has: () => true, get: (role: string) => (role === 'generator' ? gen : rev) } as any;
  const g = (...a: string[]) => Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@x.com', ...a], { cwd: t.repo });
  rmSync(join(t.repo, '.git'), { recursive: true, force: true });
  g('init', '-q');
  mkdirSync(join(t.repo, 'src'), { recursive: true });
  writeFileSync(join(t.repo, 'src/a.ts'), 'export const a = 1;\n');
  g('add', '.');
  g('commit', '-qm', 'init');
  writeFileSync(join(t.repo, 'src/a.ts'), 'export const a = 2;\n');
  const c = await connect(ctx.binding);
  const cap = await c.callTool({ name: 'capture_memory', arguments: { summary_of_attempts: '改了 a，验证通过', diff_scope: 'uncommitted' } });
  expect(text(cap)).toContain('等待批准');
}, 15_000);

test('维护者 merge_memories 与 start_review', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  await ctx.admin.put(`/projects/${ctx.projectId}/roles`, { roles: [{ memberId: ctx.humanId, role: 'maintainer' }] });
  const to = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId), sys);
  const from = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { title: '重复' }), sys);
  const c = await connect(ctx.binding);
  expect(text(await c.callTool({ name: 'merge_memories', arguments: { toId: to.id, fromIds: [from.id] } }))).toContain('已合并');
  expect((ctx.s.db.query('select status from memories where id = ?').get(from.id) as any).status).toBe('merged');
  const { installCurator } = await import('../../server/test/curator-helpers');
  installCurator(ctx.s);
  const out = text(await c.callTool({ name: 'start_review', arguments: { ids: [to.id] } }));
  expect(out).toContain('预计模型调用 1 次');
  expect(out).toContain('审查 1 条');
  expect(out).toContain('净减少');
});

test('维护者 list_proposals / decide_proposal；涉及团队标准时 Agent 确认 → HUMAN_ONLY', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  await ctx.admin.put(`/projects/${ctx.projectId}/roles`, { roles: [{ memberId: ctx.humanId, role: 'maintainer' }] });
  const { createProposal } = await import('../../server/src/curator/proposals');
  const { getTypeByName } = await import('../../server/src/catalog/types');
  const a = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { title: '重试 A' }), sys);
  const b = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { title: '重试 B' }), sys);
  const std = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { title: '标准', typeId: getTypeByName(ctx.s.db, '团队标准')!.id }), sys);
  const mk = (ids: string[], kind: 'merge' | 'delete') => createProposal(ctx.s.db, {
    runId: null, projectId: ctx.projectId, kind, memoryIds: ids, content: null, reason: '重复', mustConfirm: false, mustReason: null,
    baseVersions: Object.fromEntries(ids.map((id) => [id, 1])),
  }, new Date());
  const p1 = mk([a.id, b.id], 'merge');
  const p2 = mk([std.id], 'delete');
  const c = await connect(ctx.binding);
  const listed = text(await c.callTool({ name: 'list_proposals', arguments: {} }));
  expect(listed).toContain(p1.id);
  expect(listed).toContain('重试 B');
  expect(text(await c.callTool({ name: 'decide_proposal', arguments: { id: p1.id, action: 'apply' } }))).toContain('已执行');
  expect((ctx.s.db.query('select status from memories where id = ?').get(b.id) as any).status).toBe('merged');
  const denied = await c.callTool({ name: 'decide_proposal', arguments: { id: p2.id, action: 'apply' } });
  expect(denied.isError).toBe(true);
  expect(text(denied)).toContain('人类');
});

test('维护者 curator_command：preview 只预览不修改，confirm 后执行；cancel', async () => {
  const ctx = await serverWithAgent(t.repo);
  s = ctx.s;
  await ctx.admin.put(`/projects/${ctx.projectId}/roles`, { roles: [{ memberId: ctx.humanId, role: 'maintainer' }] });
  const a = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { title: '超时重试 A' }), sys);
  const b = insertMemory(ctx.s.db, newMemory(ctx.s, ctx.projectId, { title: '超时重试 B' }), sys);
  const { installCurator } = await import('../../server/test/curator-helpers');
  installCurator(ctx.s, () => ({ reply: '建议合并两条超时重试。', suggestions: [{ kind: 'merge', ids: [a.id, b.id], reason: '重复', content: null }] }));
  const c = await connect(ctx.binding);
  const status = () => (ctx.s.db.query('select status from memories where id = ?').get(b.id) as any).status;
  const preview = text(await c.callTool({ name: 'curator_command', arguments: { action: 'preview', text: '把讲超时重试的几条合并' } }));
  expect(preview).toContain('建议合并两条超时重试');
  expect(preview).toContain('超时重试 B');
  expect(status()).toBe('active');
  const id = /指令 (\S+)：/.exec(preview)![1]!;
  expect(text(await c.callTool({ name: 'curator_command', arguments: { action: 'confirm', id } }))).toContain('已执行 1 条');
  expect(status()).toBe('merged');
  const again = text(await c.callTool({ name: 'curator_command', arguments: { action: 'preview', text: '把讲超时重试的几条' } }));
  expect(again).toContain('没有可执行的操作');
  const id2 = /指令 (\S+)：/.exec(again)![1]!;
  expect(text(await c.callTool({ name: 'curator_command', arguments: { action: 'cancel', id: id2 } }))).toContain('已取消');
});
