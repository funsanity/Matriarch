/**
 * 混合检索评测（设计 §17 二期："混合检索对中文同义表述的召回效果优于纯关键词"）。
 * 用真实本地向量模型（不联网）在内存数据库里比较纯关键词与混合检索的命中率；不调用任何大模型。
 * 用法：MATRIARCH_EMBED_MODEL_DIR=<模型目录> bun tests/e2e/real/search-eval.ts [--report]
 * 加 --report 时把结果写到 output/reports/<日期>-search-eval.md。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createProject } from '../../../apps/server/src/catalog/projects';
import { getTypeByName } from '../../../apps/server/src/catalog/types';
import { openDb } from '../../../apps/server/src/db/index';
import { seed } from '../../../apps/server/src/db/seed';
import { getMemberByName } from '../../../apps/server/src/members/repo';
import { insertMemory } from '../../../apps/server/src/memories/store';
import { localEmbedder } from '../../../apps/server/src/search/embed';
import { hybridSearch, search } from '../../../apps/server/src/search/search';
import { backfill } from '../../../apps/server/src/search/vectors';

const ROOT = resolve(import.meta.dir, '../../..');
const modelDir = process.env.MATRIARCH_EMBED_MODEL_DIR;
if (!modelDir) {
  console.error('需要 MATRIARCH_EMBED_MODEL_DIR 指向已下载的模型目录');
  process.exit(2);
}

const MEMORIES: { key: string; title: string; summary: string; problem: string; cause: string; keywords: string[] }[] = [
  { key: 'tofixed', title: '价格 toFixed 舍入错误', summary: '1.005.toFixed(2) 得到 1.00，金额要用整数分计算', problem: '订单金额少了一分钱', cause: '二进制浮点无法精确表示 1.005', keywords: ['toFixed', '浮点', '金额'] },
  { key: 'shipping', title: '满 99 包邮边界判断写成大于', summary: '小计正好 99 元仍收运费，条件应为 >=', problem: '用户投诉满额仍收运费', cause: '比较运算符少了等号', keywords: ['运费', '包邮', '边界'] },
  { key: 'notch', title: '刘海屏下顶栏按钮被遮挡', summary: '顶栏根节点挂 SafeArea 组件', problem: 'iPhone 刘海遮住返回按钮', cause: '未适配安全区', keywords: ['SafeArea', '刘海屏'] },
  { key: 'retry', title: '接口超时重试次数多了一次', summary: '重试循环从 0 开始又用 <=，实际重试 4 次', problem: '下游被重复请求', cause: '循环边界 off-by-one', keywords: ['重试', '超时'] },
  { key: 'cache', title: '构建缓存导致运行旧代码', summary: '升级依赖后先清 .cache 再构建', problem: '改了代码页面没变化', cause: '构建缓存未失效', keywords: ['构建', '缓存'] },
  { key: 'tz', title: '日期按 UTC 解析导致差一天', summary: 'new Date("2026-01-01") 按 UTC 解析，东八区显示为前一天前', problem: '报表日期错一天', cause: '时区处理不一致', keywords: ['时区', 'Date'] },
  { key: 'leak', title: '页面切换后定时器未清理导致内存上涨', summary: '组件卸载时 clearInterval', problem: '长时间使用后越来越卡', cause: 'setInterval 没有在卸载时清除', keywords: ['setInterval', '内存泄漏'] },
  { key: 'utf8', title: '导出 CSV 用 Excel 打开中文乱码', summary: '文件开头写入 UTF-8 BOM', problem: '导出的表格中文显示成乱码', cause: 'Excel 默认按本地编码读取', keywords: ['CSV', 'BOM', '编码'] },
];

const QUERIES: { q: string; expect: string | null; kind: '同义' | '原词' | '无关' }[] = [
  { q: '金额进位误差', expect: 'tofixed', kind: '同义' },
  { q: '浮点数算钱的时候小数点后差一分', expect: 'tofixed', kind: '同义' },
  { q: '刚好达到免运费门槛却还收邮费', expect: 'shipping', kind: '同义' },
  { q: '异形屏 状态栏挡住了按钮', expect: 'notch', kind: '同义' },
  { q: '请求失败后多发了一次', expect: 'retry', kind: '同义' },
  { q: '改完代码不生效 还是老版本', expect: 'cache', kind: '同义' },
  { q: '时间显示早了一天', expect: 'tz', kind: '同义' },
  { q: '应用用久了越来越慢 占用越来越高', expect: 'leak', kind: '同义' },
  { q: '表格文件打开汉字变成问号方块', expect: 'utf8', kind: '同义' },
  { q: 'toFixed', expect: 'tofixed', kind: '原词' },
  { q: 'SafeArea', expect: 'notch', kind: '原词' },
  { q: '包邮', expect: 'shipping', kind: '原词' },
  { q: 'Kubernetes 集群证书过期', expect: null, kind: '无关' },
  { q: '数据库主从切换', expect: null, kind: '无关' },
];

const K = 3;
const db = openDb(':memory:');
seed(db);
const admin = getMemberByName(db, 'admin')!;
const project = createProject(db, { code: 'eval', name: 'eval' }, new Date());
const typeId = getTypeByName(db, '项目知识')!.id;
const idOf = new Map<string, string>();
for (const m of MEMORIES) {
  const row = insertMemory(db, {
    projectId: project.id, typeId, languageIds: [], tags: [], title: m.title, summary: m.summary,
    body: { problem: m.problem, cause: m.cause, attempts: '', solution: m.summary, verification: '单测通过', limits: '' },
    triggers: { files: [], errorSignatures: [], keywords: m.keywords }, appliesTo: [], status: 'active', authorId: admin.id,
    tool: null, source: { kind: 'import', ref: 'eval' }, evidence: [], review: { score: 90, comments: '', model: 'eval' },
    threadId: null, mergedInto: null, approvedBy: null, expiresAt: null,
  }, { kind: 'human', memberId: admin.id });
  idOf.set(row.id, m.key);
}

const embedder = await localEmbedder({ modelDir });
if (!embedder) {
  console.error('向量模型加载失败');
  process.exit(1);
}
console.log(`已补建 ${await backfill(db, embedder)} 条向量（${embedder.model}，${embedder.dim} 维，minSimilarity=${embedder.minSimilarity}）`);

const rows: string[] = [];
const score = { keyword: 0, hybrid: 0, total: 0, noiseKeyword: 0, noiseHybrid: 0, noiseTotal: 0 };
for (const t of QUERIES) {
  const q = { member: admin, projectId: project.id, text: t.q, limit: K };
  const kw = search(db, q).map((h) => idOf.get(h.entry.id)!);
  const t0 = performance.now();
  const hy = await hybridSearch(db, q, embedder);
  const ms = performance.now() - t0;
  const hyKeys = hy.hits.map((h) => idOf.get(h.entry.id)!);
  if (t.expect) {
    score.total++;
    if (kw.includes(t.expect)) score.keyword++;
    if (hyKeys.includes(t.expect)) score.hybrid++;
  } else {
    score.noiseTotal++;
    score.noiseKeyword += kw.length;
    score.noiseHybrid += hyKeys.length;
  }
  const reasons = hy.hits.map((h) => `${idOf.get(h.entry.id)}(${h.reason})`).join('，');
  rows.push(`| ${t.kind} | ${t.q} | ${t.expect ?? '—'} | ${kw.join(', ') || '（无）'} | ${hyKeys.join(', ') || '（无）'} [${hy.mode}] | ${ms.toFixed(0)} ms | ${reasons} |`);
}

const summary = `关键词命中 ${score.keyword}/${score.total}，混合命中 ${score.hybrid}/${score.total}（前 ${K} 条）；无关查询返回条数：关键词 ${score.noiseKeyword}，混合 ${score.noiseHybrid}（${score.noiseTotal} 个查询）`;
const report = [
  `# 混合检索评测（${new Date().toISOString().slice(0, 10)}）`,
  '',
  `模型：${embedder.model}（${embedder.dim} 维），记忆 ${MEMORIES.length} 条，查询 ${QUERIES.length} 个。`,
  '',
  `**结论：${summary}**`,
  '',
  '| 类别 | 查询 | 期望 | 关键词前 3 | 混合前 3 | 混合耗时 | 混合命中原因 |',
  '|---|---|---|---|---|---|---|',
  ...rows,
  '',
].join('\n');
console.log(report);
if (process.argv.includes('--report')) {
  const dir = join(ROOT, 'output', 'reports');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${new Date().toISOString().slice(0, 10)}-search-eval.md`);
  writeFileSync(file, report);
  console.log(`报告：${file}`);
}
await embedder.dispose?.();
process.exitCode = score.hybrid > score.keyword ? 0 : 1; // 自然退出：Bun 下 process.exit() 会触发 onnxruntime-node 析构崩溃
