/**
 * 构建两个单文件可执行程序：matriarch-server（内嵌后台网页）与 matriarch（员工端，内嵌本地网页）。
 * - 默认：本机平台，产物在 output/。
 * - `--target windows`：交叉编译 bun-windows-x64，产物在 output/windows/（*.exe 与 onnxruntime 的 win32-x64 动态库）。
 *   首次交叉编译时 Bun 会下载目标平台运行时（需联网，之后走缓存）。本轮不在 Windows 上测试。
 */
import { cpSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export type BuildTarget = 'native' | 'windows';

export interface BuildPlan {
  outDir: string;
  /** Bun 交叉编译目标；本机构建为 undefined。 */
  compileTarget?: Bun.Build.CompileTarget;
  executables: { entry: string; outfile: string; server: boolean }[];
  /** onnxruntime-node 预编译库所在的 bin/napi-v3/<platform>/<arch>。 */
  ort: { platform: string; arch: string };
  readme: string;
}

const README = (exe: (n: string) => string, homeDefault: string) => `Matriarch 构建产物

${exe('matriarch-server')}   服务端（API + 后台网页）
  环境变量：MATRIARCH_DATA（数据目录，默认 ./data）、MATRIARCH_PORT（默认 8741）、MATRIARCH_PUBLIC_URL
  混合检索：把向量模型 Xenova/bge-small-zh-v1.5（q8）放到 <数据目录>/models/Xenova/bge-small-zh-v1.5/，
    或用 MATRIARCH_EMBED_MODEL_DIR 指定模型目录；MATRIARCH_EMBED=off 关闭；MATRIARCH_EMBED_DOWNLOAD=1 允许自动下载。
    onnxruntime/ 目录须与 ${exe('matriarch-server')} 放在一起；模型缺失或加载失败时自动退回纯关键词检索。
  维护任务（过期、健康分、定时复审、触发复审、每周简报等）默认每小时检查一次；
    MATRIARCH_MAINTENANCE_INTERVAL_MS 可调（毫秒，最小 1000）。到点时间仍按后台设置（定时复审的小时、简报的星期与小时）。
  Git 镜像（项目设置里开启）：工作区在 <数据目录>/mirrors/，系统需装有 git；镜像只单向推送（服务端 → git）。
    默认不读取本机 git 全局配置；推送远程需要本机凭据（如 SSH 密钥、credential helper）时设 MATRIARCH_MIRROR_HOST_GIT=1。
  首次启动后用 admin / 7410 登录后台，并立即修改密码。

${exe('matriarch')}          员工端（命令行、MCP、hook、本地网页）
  matriarch login --server <地址> --name <账号>      人类登录
  matriarch install claude|codex --as <档案名> --project <项目代码>   在仓库内接入 Agent 工具（只写项目级配置）
  matriarch ui                                       打开本地网页（仅 127.0.0.1）
  matriarch help                                     全部命令
  员工端数据目录：MATRIARCH_HOME（默认 ${homeDefault}）
`;

/** 构建计划（纯函数，便于测试）。 */
export function buildPlan(target: BuildTarget, root: string, host: { platform: string; arch: string } = process): BuildPlan {
  if (target === 'windows') {
    const exe = (n: string) => `${n}.exe`;
    return {
      outDir: join(root, 'output', 'windows'),
      compileTarget: 'bun-windows-x64',
      executables: [
        { entry: 'apps/server/src/main.ts', outfile: exe('matriarch-server'), server: true },
        { entry: 'apps/client/src/cli.ts', outfile: exe('matriarch'), server: false },
      ],
      ort: { platform: 'win32', arch: 'x64' },
      readme: README(exe, '%APPDATA%\\Matriarch'),
    };
  }
  return {
    outDir: join(root, 'output'),
    executables: [
      { entry: 'apps/server/src/main.ts', outfile: 'matriarch-server', server: true },
      { entry: 'apps/client/src/cli.ts', outfile: 'matriarch', server: false },
    ],
    ort: { platform: host.platform, arch: host.arch },
    readme: README((n) => n, '~/.matriarch'),
  };
}

export function parseTarget(argv: string[]): BuildTarget {
  const i = argv.findIndex((a) => a === '--target' || a.startsWith('--target='));
  if (i === -1) return 'native';
  const v = argv[i]!.includes('=') ? argv[i]!.split('=')[1] : argv[i + 1];
  if (v === 'windows' || v === 'native') return v;
  throw new Error(`未知构建目标：${v}（可选 native、windows）`);
}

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

export async function build(target: BuildTarget, root = resolve(import.meta.dir, '..')): Promise<BuildPlan> {
  const plan = buildPlan(target, root);
  mkdirSync(plan.outDir, { recursive: true });
  for (const t of plan.executables) {
    const file = join(plan.outDir, t.outfile);
    rmSync(file, { force: true });
    const result = await Bun.build({
      entrypoints: [join(root, t.entry)],
      compile: plan.compileTarget ? { outfile: file, target: plan.compileTarget } : { outfile: file },
      minify: true,
      plugins: t.server ? [stubSharp] : [],
    });
    if (!result.success) {
      for (const log of result.logs) console.error(log);
      throw new Error(`构建失败：${t.entry}`);
    }
  }

  // 混合检索：单文件产物无法携带 onnxruntime 的原生动态库，放到 <产物目录>/onnxruntime/，服务端启动时按绝对路径预加载
  // （Windows：onnxruntime.dll 与 DirectML.dll，来自 onnxruntime-node 包自带的 win32-x64 预编译库）
  const transformersDir = dirname(Bun.resolveSync('@huggingface/transformers/package.json', join(root, 'apps/server')));
  const ortBin = join(dirname(Bun.resolveSync('onnxruntime-node/package.json', transformersDir)), 'bin', 'napi-v3', plan.ort.platform, plan.ort.arch);
  const ortOut = join(plan.outDir, 'onnxruntime');
  rmSync(ortOut, { recursive: true, force: true });
  mkdirSync(ortOut, { recursive: true });
  for (const f of readdirSync(ortBin)) if (!f.endsWith('.node')) cpSync(join(ortBin, f), join(ortOut, f));

  writeFileSync(join(plan.outDir, 'README.txt'), plan.readme);
  return plan;
}

if (import.meta.main) {
  try {
    const plan = await build(parseTarget(process.argv.slice(2)));
    console.log(`已构建：${plan.executables.map((t) => join(plan.outDir, t.outfile)).join('、')}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
