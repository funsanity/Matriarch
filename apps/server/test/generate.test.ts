import { afterEach, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { dbModelRegistry, setModelConfig } from '../src/models/registry';
import { truncateForModel, type CaptureInput } from '../src/pipeline/truncate';
import { api, newMemory, startTestServer, type TestServer } from './helpers';
import { insertMemory } from '../src/memories/store';
import { publicProjectId } from '../src/catalog/projects';

const DIFF = [
  'diff --git a/assets/ui/TopBar.ts b/assets/ui/TopBar.ts',
  '--- a/assets/ui/TopBar.ts',
  '+++ b/assets/ui/TopBar.ts',
  '@@ -1,3 +1,4 @@',
  ' const bar = root;',
  '+bar.addComponent(SafeArea);',
].join('\n');

function fileDiff(path: string, lines: number): string {
  const body = Array.from({ length: lines }, (_, i) => `+const v${i} = ${i}; // ${'x'.repeat(30)}`).join('\n');
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,${lines} @@\n${body}`;
}

const base = (o: Partial<CaptureInput> = {}): CaptureInput => ({ projectId: 'p', source: { kind: 'web', ref: '' }, tool: null, diff: DIFF, ...o });

test('80 000 字符 diff 按文件截断到 ≤ 60 000，超出的文件只留文件名与行数', () => {
  const diff = [fileDiff('a.ts', 600), fileDiff('b.ts', 600), fileDiff('c.ts', 600)].join('\n');
  expect(diff.length).toBeGreaterThan(80_000);
  const { input, truncated } = truncateForModel(base({ diff }));
  expect(truncated).toBe(true);
  expect(input.diff.length).toBeLessThanOrEqual(60_000);
  expect(input.diff).toContain('diff --git a/a.ts b/a.ts');
  expect(input.diff).toContain('c.ts');
  expect(input.diff).toMatch(/c\.ts.*\+600/);
});

test('单个超大文件也不会超过上限', () => {
  const { input, truncated } = truncateForModel(base({ diff: fileDiff('huge.ts', 5000) }));
  expect(truncated).toBe(true);
  expect(input.diff.length).toBeLessThanOrEqual(60_000);
  expect(input.diff).toContain('huge.ts');
});

test('5 MB 会话截到 ≤ 40 000 并保留报错行', () => {
  const filler = (n: number) => Array.from({ length: n }, (_, i) => `log line ${i} ${'.'.repeat(60)}`);
  const lines = [...filler(40_000), "TypeError: Cannot read properties of undefined (reading 'safeInsets')", ...filler(40_000)];
  const session = lines.join('\n');
  expect(session.length).toBeGreaterThan(5_000_000);
  const { input, truncated } = truncateForModel(base({ session }));
  expect(truncated).toBe(true);
  expect(input.session!.length).toBeLessThanOrEqual(40_000);
  expect(input.session).toContain("reading 'safeInsets'");
  expect(input.session!.endsWith(lines.at(-1)!)).toBe(true);
});

test('小输入不截断', () => {
  const r = truncateForModel(base({ session: 'short' }));
  expect(r.truncated).toBe(false);
  expect(r.input.diff).toBe(DIFF);
});

let s: TestServer;
afterEach(() => s?.stop());

async function setup(script: string) {
  s = await startTestServer();
  s.deps.models = dbModelRegistry(s.db, { tmpBase: resolve('temp/model-tmp') });
  setModelConfig(s.db, 'generator', { kind: 'fake', script });
  const admin = api(s, await s.login('admin', '7410'));
  const project = (await admin.post('/projects', { code: 'game', name: '游戏' })).body.project;
  return { admin, project };
}

test('worth=false 时 Draft 不含 candidate', async () => {
  const { admin, project } = await setup('gen-not-worth');
  const r = await admin.post('/drafts', { projectId: project.id, source: { kind: 'web', ref: '' }, tool: null, diff: DIFF });
  expect(r.status).toBe(200);
  expect(r.body.draft.worth).toBe(false);
  expect(r.body.draft.candidate).toBeUndefined();
  expect(r.body.draft.reasonIfNot).toContain('未解决');
});

test('引用 diff 中不存在的文件的证据被剔除；triggers.files 取证据路径；未知语言被忽略', async () => {
  const { admin, project } = await setup('gen-worth');
  const r = await admin.post('/drafts', { projectId: project.id, source: { kind: 'web', ref: '' }, tool: 'claude-code', diff: DIFF });
  const d = r.body.draft;
  expect(d.worth).toBe(true);
  expect(d.candidate.evidence).toEqual([{ path: 'assets/ui/TopBar.ts', lines: '10-20' }]);
  expect(d.candidate.triggers.files).toEqual(['assets/ui/TopBar.ts']);
  expect(d.candidate.languageIds).toHaveLength(1);
  expect(d.candidate.authorId).toBeTruthy();
  expect(d.candidate.projectId).toBe(project.id);
  const stored = s.db.query('select expires_at, created_at from drafts where id = ?').get(d.id) as any;
  expect(Date.parse(stored.expires_at) - Date.parse(stored.created_at)).toBe(24 * 3600_000);
});

test('报错特征出现在不含 error 关键词的行上（如错误码）也能保留；上下文里没有的特征被剔除', async () => {
  const { admin, project } = await setup('gen-code-signature');
  const session = '用户：顶栏按钮被挡住\n助手：日志里出现 E_SAFE_INSETS，调偏移无效\n工具输出：build failed with exit 1';
  const r = await admin.post('/drafts', { projectId: project.id, source: { kind: 'web', ref: '' }, tool: null, diff: DIFF, session });
  expect(r.body.draft.candidate.triggers.errorSignatures).toEqual(['E_SAFE_INSETS']);
});

test('证据全被剔除 → worth=false 且 reasonIfNot=NO_EVIDENCE', async () => {
  const { admin, project } = await setup('gen-worth');
  const r = await admin.post('/drafts', { projectId: project.id, source: { kind: 'web', ref: '' }, tool: null, diff: DIFF, agentSummary: 'GHOST' });
  expect(r.body.draft.worth).toBe(false);
  expect(r.body.draft.reasonIfNot).toBe('NO_EVIDENCE');
  expect(r.body.draft.candidate).toBeUndefined();
});

test('AI 暂停时 POST /drafts → 423', async () => {
  const { admin, project } = await setup('gen-worth');
  await admin.post('/ai/pause');
  const r = await admin.post('/drafts', { projectId: project.id, source: { kind: 'web', ref: '' }, tool: null, diff: DIFF });
  expect(r.status).toBe(423);
});

test('存在相似记忆时 similar[0].suggestThread=true', async () => {
  const { admin, project } = await setup('gen-worth');
  const existing = insertMemory(s.db, newMemory(s, project.id), { kind: 'system-ai', role: 'reviewer' });
  const r = await admin.post('/drafts', { projectId: project.id, source: { kind: 'web', ref: '' }, tool: null, diff: DIFF });
  expect(r.body.draft.similar[0]).toEqual({ id: existing.id, title: existing.title, suggestThread: true });
});

test('访客不能生成草稿；未配置模型 → 503', async () => {
  const { admin, project } = await setup('gen-worth');
  s.db.run("delete from model_configs");
  const r = await admin.post('/drafts', { projectId: project.id, source: { kind: 'web', ref: '' }, tool: null, diff: DIFF });
  expect(r.status).toBe(503);
  expect(r.body.code).toBe('MODEL_NOT_CONFIGURED');
  await admin.post('/members', { name: 'V', kind: 'human', password: 'pass-v' });
  const v = (await admin.get('/members')).body.members.find((m: any) => m.name === 'V');
  await admin.put(`/projects/${project.id}/roles`, { roles: [{ memberId: v.id, role: 'visitor' }] });
  const pv = await api(s, await s.login('V', 'pass-v')).post('/drafts', { projectId: project.id, source: { kind: 'web', ref: '' }, tool: null, diff: DIFF });
  expect(pv.status).toBe(403);
  expect(publicProjectId(s.db)).toBeTruthy();
});
