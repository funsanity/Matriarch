/** 构建两个单文件可执行程序到 output/：matriarch-server（内嵌后台网页）与 matriarch（员工端，内嵌本地网页）。 */
import { cpSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const out = join(root, 'output');
mkdirSync(out, { recursive: true });

/**
 * @huggingface/transformers 在 Node/Bun 环境会顶层 import sharp（只用于图片处理）。服务端只做文本向量，
 * 编译进单文件后 sharp 的原生库无法加载，所以换成一个占位模块（真值即可通过 transformers 的检测；调用即报错）。
 */
const stubSharp: Bun.BunPlugin = {
  name: 'stub-sharp',
  setup(build) {
    build.onResolve({ filter: /^sharp$/ }, () => ({ path: 'sharp', namespace: 'stub-sharp' }));
    build.onLoad({ filter: /.*/, namespace: 'stub-sharp' }, () => ({
      contents: 'export default function sharp() { throw new Error("sharp is not bundled: Matriarch only embeds text"); }',
      loader: 'js',
    }));
  },
};

const targets = [
  { entry: 'apps/server/src/main.ts', outfile: 'matriarch-server', plugins: [stubSharp] },
  { entry: 'apps/client/src/cli.ts', outfile: 'matriarch', plugins: [] },
];

for (const t of targets) {
  const file = join(out, t.outfile);
  rmSync(file, { force: true });
  const result = await Bun.build({ entrypoints: [join(root, t.entry)], compile: { outfile: file }, minify: true, plugins: t.plugins });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    console.error(`构建失败：${t.entry}`);
    process.exit(1);
  }
}

// 混合检索：单文件产物无法携带 onnxruntime 的原生动态库，放到 output/onnxruntime/，服务端启动时按绝对路径预加载
const transformersDir = dirname(Bun.resolveSync('@huggingface/transformers/package.json', join(root, 'apps/server')));
const ortBin = join(dirname(Bun.resolveSync('onnxruntime-node/package.json', transformersDir)), 'bin', 'napi-v3', process.platform, process.arch);
const ortOut = join(out, 'onnxruntime');
rmSync(ortOut, { recursive: true, force: true });
mkdirSync(ortOut, { recursive: true });
for (const f of readdirSync(ortBin)) if (!f.endsWith('.node')) cpSync(join(ortBin, f), join(ortOut, f));

writeFileSync(join(out, 'README.txt'), `Matriarch 构建产物

matriarch-server   服务端（API + 后台网页）
  环境变量：MATRIARCH_DATA（数据目录，默认 ./data）、MATRIARCH_PORT（默认 8741）、MATRIARCH_PUBLIC_URL
  混合检索：把向量模型 Xenova/bge-small-zh-v1.5（q8）放到 <数据目录>/models/Xenova/bge-small-zh-v1.5/，
    或用 MATRIARCH_EMBED_MODEL_DIR 指定模型目录；MATRIARCH_EMBED=off 关闭；MATRIARCH_EMBED_DOWNLOAD=1 允许自动下载。
    onnxruntime/ 目录须与 matriarch-server 放在一起；模型缺失或加载失败时自动退回纯关键词检索。
  维护任务（过期、健康分、定时复审、触发复审、每周简报等）默认每小时检查一次；
    MATRIARCH_MAINTENANCE_INTERVAL_MS 可调（毫秒，最小 1000）。到点时间仍按后台设置（定时复审的小时、简报的星期与小时）。
  首次启动后用 admin / 7410 登录后台，并立即修改密码。

matriarch          员工端（命令行、MCP、hook、本地网页）
  matriarch login --server <地址> --name <账号>      人类登录
  matriarch install claude|codex --as <档案名> --project <项目代码>   在仓库内接入 Agent 工具（只写项目级配置）
  matriarch ui                                       打开本地网页（仅 127.0.0.1）
  matriarch help                                     全部命令
  员工端数据目录：MATRIARCH_HOME（默认 ~/.matriarch）
`);
console.log(`已构建：${targets.map((t) => join('output', t.outfile)).join('、')}`);
