import { afterEach, expect, test } from 'bun:test';
import { publicProjectId } from '../src/catalog/projects';
import { getMember } from '../src/members/repo';
import { insertMemory, setStatus, updateMemory } from '../src/memories/store';
import { fakeEmbedder, type Embedder } from '../src/search/embed';
import { hybridSearch, rrfFuse, search } from '../src/search/search';
import { backfill, indexMemory, vectorText } from '../src/search/vectors';
import { api, newMemory, startTestServer, type TestServer } from './helpers';

let s: TestServer;
afterEach(() => s?.stop());

const SYN = [['舍入', '进位'], ['误差', '错误'], ['超时', '卡住']];

async function setup(embedder?: Embedder | null) {
  s = await startTestServer(embedder ? { embedder } : {});
  const admin = api(s, await s.login('admin', '7410'));
  const p = (await admin.post('/projects', { code: 'p', name: 'p' })).body.project;
  const other = (await admin.post('/projects', { code: 'o', name: 'o' })).body.project;
  const me = getMember(s.db, (await admin.get('/me')).body.member.id)!;
  const actor = { kind: 'human' as const, memberId: me.id };
  const add = (projectId: string, title: string, summary = '摘要', extra = {}) =>
    insertMemory(s.db, newMemory(s, projectId, { title, summary, tags: [], triggers: { files: [], errorSignatures: [], keywords: [] }, ...extra }), actor, new Date());
  return { admin, p, other, me, actor, add };
}

const vectorRows = () => s.db.query('select memory_id id, version, model, dim from memory_vectors order by memory_id').all() as { id: string; version: number; model: string; dim: number }[];

test('同义表述：关键词检索无结果，混合检索命中，mode=hybrid', async () => {
  const emb = fakeEmbedder(SYN);
  const { admin, p, me, add } = await setup(emb);
  const m = add(p.id, 'toFixed 舍入错误', '价格 1.005 变成 1.00');
  add(p.id, '刘海屏适配', '顶栏按钮被遮挡');
  await backfill(s.db, emb);
  const q = { member: me, projectId: p.id, text: '金额进位误差' };
  expect(search(s.db, q)).toEqual([]);
  const r = await hybridSearch(s.db, q, emb);
  expect(r.mode).toBe('hybrid');
  expect(r.hits.map((h) => h.entry.id)).toEqual([m.id]);
  expect(r.hits[0]!.reason).toContain('语义');
  const http = await admin.get(`/search?project=${p.id}&q=${encodeURIComponent('金额进位误差')}`);
  expect(http.status).toBe(200);
  expect(http.body.mode).toBe('hybrid');
  expect(http.body.hits.map((h: any) => h.entry.id)).toEqual([m.id]);
});

test('embedder 为 null → mode=keyword，结果与一期 search() 完全一致', async () => {
  const { admin, p, me, add } = await setup(null);
  add(p.id, '接口超时重试要加抖动');
  add(p.id, '超时 公共', '摘要', { projectId: publicProjectId(s.db) });
  add(p.id, '刘海屏适配');
  const q = { member: me, projectId: p.id, text: '超时' };
  const r = await hybridSearch(s.db, q, null);
  expect(r.mode).toBe('keyword');
  expect(r.hits).toEqual(search(s.db, q));
  expect(r.hits).toHaveLength(2);
  const http = await admin.get(`/search?project=${p.id}&q=${encodeURIComponent('超时')}`);
  expect(http.body.mode).toBe('keyword');
  expect(http.body.hits).toEqual(JSON.parse(JSON.stringify(search(s.db, q))));
});

test('embed 抛错 → 退回 keyword，不报错（检索与路由都不受影响）', async () => {
  const broken: Embedder = { model: 'broken', dim: 3, embed: async () => { throw new Error('onnx exploded'); } };
  const { admin, p, me, add } = await setup(broken);
  add(p.id, '接口超时重试要加抖动');
  const q = { member: me, projectId: p.id, text: '超时' };
  const r = await hybridSearch(s.db, q, broken);
  expect(r.mode).toBe('keyword');
  expect(r.hits).toEqual(search(s.db, q));
  const http = await admin.get(`/search?project=${p.id}&q=${encodeURIComponent('超时')}`);
  expect(http.status).toBe(200);
  expect(http.body.mode).toBe('keyword');
  expect(http.body.hits).toHaveLength(1);
});

test('查询向量维度与 embedder 声明不符 → 退回 keyword', async () => {
  const liar: Embedder = { model: 'liar', dim: 8, embed: async (t) => t.map(() => new Float32Array(3).fill(1)) };
  const { p, me, add } = await setup(null);
  add(p.id, '接口超时重试要加抖动');
  const r = await hybridSearch(s.db, { member: me, projectId: p.id, text: '超时' }, liar);
  expect(r.mode).toBe('keyword');
  expect(r.hits).toHaveLength(1);
});

test('换模型名 → 旧向量失效（mode=keyword），backfill 重建全部向量后恢复 hybrid', async () => {
  const a = fakeEmbedder(SYN, { model: 'fake-a' });
  const { p, me, add } = await setup(null);
  const m1 = add(p.id, 'toFixed 舍入错误');
  const m2 = add(p.id, '请求卡住没有响应');
  expect(await backfill(s.db, a)).toBe(2);
  expect(await backfill(s.db, a)).toBe(0); // 已是最新，不重复计算
  expect(vectorRows().map((r) => r.model)).toEqual(['fake-a', 'fake-a']);

  const b = fakeEmbedder([...SYN, ['抖动']], { model: 'fake-b' });
  const q = { member: me, projectId: p.id, text: '金额进位误差' };
  expect((await hybridSearch(s.db, q, b)).mode).toBe('keyword');
  expect(await backfill(s.db, b)).toBe(2);
  expect(vectorRows()).toEqual([
    { id: m1.id, version: 1, model: 'fake-b', dim: 4 },
    { id: m2.id, version: 1, model: 'fake-b', dim: 4 },
  ].sort((x, y) => x.id.localeCompare(y.id)));
  const r = await hybridSearch(s.db, q, b);
  expect(r.mode).toBe('hybrid');
  expect(r.hits.map((h) => h.entry.id)).toEqual([m1.id]);
});

test('backfill 尊重 limit，并重建版本落后的向量', async () => {
  const emb = fakeEmbedder(SYN);
  const { p, actor, add } = await setup(null);
  const m1 = add(p.id, 'toFixed 舍入错误');
  add(p.id, '请求卡住没有响应');
  add(p.id, '刘海屏适配');
  expect(await backfill(s.db, emb, 2)).toBe(2);
  expect(await backfill(s.db, emb, 2)).toBe(1);
  updateMemory(s.db, m1.id, { summary: '新摘要' }, 1, actor);
  expect(await backfill(s.db, emb)).toBe(1);
  expect(vectorRows().find((r) => r.id === m1.id)!.version).toBe(2);
  // 向量版本比记忆还新（异常残留）也要被覆盖，否则后台补建会无限循环
  s.db.run('update memory_vectors set version = 99 where memory_id = ?', [m1.id]);
  expect(await backfill(s.db, emb)).toBe(1);
  expect(await backfill(s.db, emb)).toBe(0);
});

test('记忆生效 / 修改时自动建向量；进回收站后删除向量', async () => {
  const emb = fakeEmbedder(SYN);
  const { p, actor, add } = await setup(emb);
  const m = add(p.id, 'toFixed 舍入错误');
  await Bun.sleep(10);
  expect(vectorRows()).toEqual([{ id: m.id, version: 1, model: emb.model, dim: emb.dim }]);
  updateMemory(s.db, m.id, { title: 'toFixed 舍入错误（更新）' }, 1, actor);
  await Bun.sleep(10);
  expect(vectorRows()[0]!.version).toBe(2);
  setStatus(s.db, m.id, 'recycled', actor);
  await Bun.sleep(10);
  expect(vectorRows()).toEqual([]);
});

test('回收站、待审与无权项目的记忆不会经向量侧泄露', async () => {
  const emb = fakeEmbedder(SYN);
  const { p, other, me, actor, add } = await setup(null);
  const visible = add(p.id, 'toFixed 舍入错误');
  const pub = add(publicProjectId(s.db), '公共：价格舍入错误');
  const recycled = add(p.id, '回收：舍入错误');
  const pending = add(p.id, '待审：舍入错误', '摘要', { status: 'pending' });
  const foreign = add(other.id, '别的项目：舍入错误');
  // 先把所有记忆（含待审）都强行写入向量，模拟残留向量
  for (const m of [visible, pub, recycled, pending, foreign]) await indexMemory(s.db, emb, m);
  setStatus(s.db, recycled.id, 'recycled', actor);
  await indexMemory(s.db, emb, { ...recycled, status: 'active' }); // 残留
  const r = await hybridSearch(s.db, { member: me, projectId: p.id, text: '金额进位误差' }, emb);
  expect(r.mode).toBe('hybrid');
  expect(r.hits.map((h) => h.entry.id).sort()).toEqual([visible.id, pub.id].sort());
});

test('类型与语言过滤同样作用于向量侧', async () => {
  const emb = fakeEmbedder(SYN);
  const { p, me, add } = await setup(null);
  const m = add(p.id, 'toFixed 舍入错误');
  await backfill(s.db, emb);
  const r = await hybridSearch(s.db, { member: me, projectId: p.id, text: '金额进位误差', typeIds: ['no-such-type'] }, emb);
  expect(r.hits).toEqual([]);
  const r2 = await hybridSearch(s.db, { member: me, projectId: p.id, text: '金额进位误差', typeIds: [m.typeId] }, emb);
  expect(r2.hits.map((h) => h.entry.id)).toEqual([m.id]);
});

test('两路都命中的记忆排在只命中一路的前面（RRF k=60）', async () => {
  expect(rrfFuse([['a', 'b'], ['b', 'c']], 60).map(([id]) => id)).toEqual(['b', 'a', 'c']);
  const fused = new Map(rrfFuse([['a'], ['a']], 60));
  expect(fused.get('a')).toBeCloseTo(2 / 61);

  const emb = fakeEmbedder(SYN);
  const { p, me, add } = await setup(null);
  const kwOnly = add(p.id, '价格规则说明书', '无关内容');   // 只有关键词"价格规则"命中
  const both = add(p.id, '价格规则导致误差', '两路都命中'); // 关键词 + 向量都命中
  const vecOnly = add(p.id, '进位产生错误', '只有向量命中');
  await backfill(s.db, emb);
  const r = await hybridSearch(s.db, { member: me, projectId: p.id, text: '价格规则 误差' }, emb);
  expect(r.mode).toBe('hybrid');
  expect(r.hits[0]!.entry.id).toBe(both.id);
  expect(r.hits.map((h) => h.entry.id).sort()).toEqual([kwOnly.id, both.id, vecOnly.id].sort());
});

test('fakeEmbedder：同组同义词映射到同一维；向量文本含标题、摘要、问题、原因与关键词', async () => {
  const emb = fakeEmbedder(SYN);
  expect(emb.dim).toBe(3);
  const [a, b, c] = await emb.embed(['进位误差', '舍入错误', '刘海屏'], 'passage');
  expect(Array.from(a!)).toEqual(Array.from(b!));
  expect(Array.from(c!)).toEqual([0, 0, 0]);
  s = await startTestServer();
  const m = { ...newMemory(s, 'x', { title: 'T', summary: 'S', triggers: { files: [], errorSignatures: [], keywords: ['K1', 'K2'] } }), id: 'id', version: 1, createdAt: '', updatedAt: '' };
  const text = vectorText(m);
  for (const part of ['T', 'S', '按钮被遮挡', '未挂 SafeArea', 'K1', 'K2']) expect(text).toContain(part);
  expect(text).not.toContain('iPhone 14'); // 验证结果不进向量文本
});

test('配置：默认开启、模型目录默认 <数据目录>/models；MATRIARCH_EMBED=off 关闭；默认不下载', async () => {
  const { loadServerConfig } = await import('../src/config');
  const { join } = await import('node:path');
  expect(loadServerConfig({ MATRIARCH_DATA: '/d' }).embed).toEqual({ enabled: true, fake: false, modelDir: join('/d', 'models'), allowDownload: false });
  expect(loadServerConfig({ MATRIARCH_EMBED: 'off' }).embed.enabled).toBe(false);
  expect(loadServerConfig({ MATRIARCH_EMBED_MODEL_DIR: '/m', MATRIARCH_EMBED_DOWNLOAD: '1' }).embed).toMatchObject({ modelDir: '/m', allowDownload: true });
});

test('配置：MATRIARCH_EMBED=fake 只在 MATRIARCH_FAKE_MODELS 设置时生效，否则关闭向量（不加载真实模型）', async () => {
  const { loadServerConfig } = await import('../src/config');
  expect(loadServerConfig({ MATRIARCH_EMBED: 'fake', MATRIARCH_FAKE_MODELS: '/fake' }).embed).toMatchObject({ enabled: true, fake: true });
  expect(loadServerConfig({ MATRIARCH_EMBED: 'fake' }).embed).toMatchObject({ enabled: false, fake: false });
  expect(loadServerConfig({ MATRIARCH_FAKE_MODELS: '/fake' }).embed).toMatchObject({ enabled: true, fake: false });
});

test('内置同义词假向量器：中文同义表述相似、无关文本不相似', async () => {
  const { builtinFakeEmbedder } = await import('../src/search/embed');
  const emb = builtinFakeEmbedder();
  expect(emb.model).toBe('fake-builtin');
  const [doc, para, other] = await emb.embed(['接口限流导致请求被拒绝', '请求太频繁被服务器挡住了', '刘海屏按钮被遮挡'], 'passage');
  const dot = (a: Float32Array, b: Float32Array) => a.reduce((n, x, i) => n + x * b[i]!, 0);
  expect(dot(doc!, para!)).toBeGreaterThan(0.5);
  expect(dot(doc!, other!)).toBe(0);
});

test('localEmbedder：模型文件缺失且不允许下载 → 立即返回 null，不加载 onnx', async () => {
  const { localEmbedder } = await import('../src/search/embed');
  const logs: string[] = [];
  const t0 = Date.now();
  expect(await localEmbedder({ modelDir: '/nonexistent-matriarch-models', log: (m) => logs.push(m) })).toBeNull();
  expect(Date.now() - t0).toBeLessThan(500);
  expect(logs.join('')).toContain('未找到向量模型');
});
