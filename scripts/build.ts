/**
 * 构建两个单文件可执行程序：matriarch-server（内嵌后台网页）与 matriarch（客户端，内嵌本地网页）。
 * - 默认：本机平台，产物在 output/；客户端另复制一份到 output/clients/<clientFileName>，本机运行的服务端即可提供本平台的成员一键安装。
 * - `--target windows`：交叉编译 bun-windows-x64，产物在 output/windows/（*.exe 与 onnxruntime 的 win32-x64 动态库）。
 * - `--release [--platforms darwin-arm64,linux-x64,…]`：发布包（默认全部平台）。客户端全部平台各编译一次到 output/release/clients/，
 *   每个平台一个服务端安装包目录 output/release/matriarch-server-<平台>/ 并打包（Windows 为 .zip，其余 .tar.gz），附 SHA256SUMS.txt。
 * 交叉编译时 Bun 会下载目标平台运行时（需联网，之后走缓存）；未设置 BUN_INSTALL_CACHE_DIR 时缓存到项目内 temp/bun-cache（不写 ~/.bun）。
 */
import { closeSync, constants, copyFileSync, cpSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync, chmodSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { BUN_TARGETS, PLATFORM_KEYS, clientFileName, isWindowsKey, platformKey, serverFileName, type PlatformKey } from '../apps/shared/src/platforms';
import { VERSION } from '../apps/shared/src/version';

export type BuildTarget = 'native' | 'windows';

export interface BuildPlan {
  outDir: string;
  /** Bun 交叉编译目标；本机构建为 undefined。 */
  compileTarget?: Bun.Build.CompileTarget;
  executables: { entry: string; outfile: string; server: boolean }[];
  /** onnxruntime-node 预编译库所在的 bin/napi-v3/<platform>/<arch>。 */
  ort: { platform: string; arch: string };
  /** 客户端复制到 clients/（相对 outDir），供服务端 /downloads 提供；平台不在发布列表里时没有。 */
  clientCopy?: { from: string; to: string };
  readme: string;
}

const SERVER_ENTRY = 'apps/server/src/main.ts';
const CLIENT_ENTRY = 'apps/client/src/cli.ts';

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
  成员一键安装：服务端从 clients/ 目录（或 MATRIARCH_CLIENTS_DIR）提供客户端下载，命令见后台「成员与角色」页的「成员安装」卡片。
    本机构建只带本平台的客户端；全部平台的安装包用 bun run build --release 生成。
  首次启动后用 admin / 7410 登录后台，并立即修改密码。

${exe('matriarch')}          客户端（命令行、MCP、hook、本地网页）
  matriarch login --server <地址> --name <账号>      人类登录
  matriarch install [<工具>] [--as <档案名>] [--project <项目代码>]
                                                     在仓库内接入 Agent 工具（只写项目级配置）；
                                                     工具：claude codex gemini qoder dsh trae workbuddy pi cursor vscode
  matriarch ui                                       打开本地网页（仅 127.0.0.1）
  matriarch help                                     全部命令
  客户端数据目录：MATRIARCH_HOME（默认 ${homeDefault}）
`;

/** 构建计划（纯函数，便于测试）。 */
export function buildPlan(target: BuildTarget, root: string, host: { platform: string; arch: string } = process): BuildPlan {
  if (target === 'windows') {
    const exe = (n: string) => `${n}.exe`;
    return {
      outDir: join(root, 'output', 'windows'),
      compileTarget: 'bun-windows-x64',
      executables: [
        { entry: SERVER_ENTRY, outfile: exe('matriarch-server'), server: true },
        { entry: CLIENT_ENTRY, outfile: exe('matriarch'), server: false },
      ],
      ort: { platform: 'win32', arch: 'x64' },
      clientCopy: { from: exe('matriarch'), to: join('clients', clientFileName('windows-x64')) },
      readme: README(exe, '%APPDATA%\\Matriarch'),
    };
  }
  const key = platformKey(host.platform, host.arch);
  return {
    outDir: join(root, 'output'),
    executables: [
      { entry: SERVER_ENTRY, outfile: 'matriarch-server', server: true },
      { entry: CLIENT_ENTRY, outfile: 'matriarch', server: false },
    ],
    ort: { platform: host.platform, arch: host.arch },
    ...(key ? { clientCopy: { from: key === 'windows-x64' ? 'matriarch.exe' : 'matriarch', to: join('clients', clientFileName(key)) } } : {}),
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

export type BuildArgs = { mode: BuildTarget } | { mode: 'release'; platforms: PlatformKey[] };

export function parseBuildArgs(argv: string[]): BuildArgs {
  const release = argv.includes('--release');
  const pi = argv.findIndex((a) => a === '--platforms' || a.startsWith('--platforms='));
  if (!release) {
    if (pi !== -1) throw new Error('--platforms 只能与 --release 一起使用');
    return { mode: parseTarget(argv) };
  }
  if (argv.some((a) => a === '--target' || a.startsWith('--target='))) throw new Error('--release 与 --target 不能同时使用');
  if (pi === -1) return { mode: 'release', platforms: [...PLATFORM_KEYS] };
  const raw = argv[pi]!.includes('=') ? argv[pi]!.slice(argv[pi]!.indexOf('=') + 1) : (argv[pi + 1] ?? '');
  const platforms = raw.split(',').map((s) => s.trim()).filter(Boolean);
  for (const p of platforms) if (!(PLATFORM_KEYS as readonly string[]).includes(p)) throw new Error(`未知平台：${p}（可选 ${PLATFORM_KEYS.join('、')}）`);
  if (platforms.length === 0) throw new Error('--platforms 不能为空');
  return { mode: 'release', platforms: [...new Set(platforms)] as PlatformKey[] };
}

/** 交叉编译下载的 Bun 运行时缓存到项目内（除非已显式设置 BUN_INSTALL_CACHE_DIR）。 */
export function cacheEnv(env: Record<string, string | undefined>, root: string): Record<string, string | undefined> {
  return env.BUN_INSTALL_CACHE_DIR ? env : { ...env, BUN_INSTALL_CACHE_DIR: join(root, 'temp', 'bun-cache') };
}

// ── 发布包 ──

const ORT_DIR: Record<PlatformKey, { platform: string; arch: string }> = {
  'darwin-arm64': { platform: 'darwin', arch: 'arm64' },
  'darwin-x64': { platform: 'darwin', arch: 'x64' },
  'linux-x64': { platform: 'linux', arch: 'x64' },
  'linux-arm64': { platform: 'linux', arch: 'arm64' },
  'windows-x64': { platform: 'win32', arch: 'x64' },
};

export interface ReleasePlan {
  releaseDir: string;
  clientsDir: string;
  clients: { key: PlatformKey; target: string; outfile: string }[];
  bundles: {
    key: PlatformKey;
    name: string;
    dir: string;
    target: string;
    /** 服务端可执行文件名（在 dir 内） */
    server: string;
    ort: { platform: string; arch: string };
    archive: string;
  }[];
  sums: string;
}

export function releasePlan(root: string, platforms: readonly PlatformKey[]): ReleasePlan {
  const releaseDir = join(root, 'output', 'release');
  const clientsDir = join(releaseDir, 'clients');
  return {
    releaseDir,
    clientsDir,
    clients: PLATFORM_KEYS.map((key) => ({ key, target: BUN_TARGETS[key], outfile: join(clientsDir, clientFileName(key)) })),
    bundles: platforms.map((key) => {
      const name = `matriarch-server-${key}`;
      return { key, name, dir: join(releaseDir, name), target: BUN_TARGETS[key], server: serverFileName(key), ort: ORT_DIR[key], archive: join(releaseDir, `${name}${isWindowsKey(key) ? '.zip' : '.tar.gz'}`) };
    }),
    sums: join(releaseDir, 'SHA256SUMS.txt'),
  };
}

/**
 * 安装包只带服务端启动时预加载的 onnxruntime 动态库（见 apps/server/src/search/embed.ts）：
 * macOS libonnxruntime.<版本>.dylib；Linux libonnxruntime.so.1（onnxruntime_binding.node 依赖的 SONAME）；
 * Windows onnxruntime.dll 与它依赖的 DirectML.dll。providers_shared（CUDA 等加速器才用）与 .node 不带。
 */
export function ortLibFiles(platform: string, files: string[]): string[] {
  return files.filter((f) => {
    if (platform === 'darwin') return /^libonnxruntime\.\d[\d.]*\.dylib$/.test(f);
    if (platform === 'win32') return f === 'onnxruntime.dll' || f === 'DirectML.dll';
    return f === 'libonnxruntime.so.1';
  });
}

const crlf = (s: string) => s.replace(/\r?\n/g, '\r\n');

/** 安装包里的一键安装入口：切到安装包目录后运行 matriarch-server install（由服务端实现问答、体检与注册服务）。 */
export function wrapperFiles(key: PlatformKey): Record<string, string> {
  if (!isWindowsKey(key)) {
    // macOS 程序只做了 ad-hoc 签名、未经公证：浏览器下载的压缩包带 com.apple.quarantine，解出的文件继承它，
    // Gatekeeper 会拦下 matriarch-server（"无法验证开发者"），复制到安装目录的 onnxruntime 动态库也会带上。
    // 先在 cd 之前（$0 可能是相对路径）去掉整个安装包目录的隔离属性；失败不影响后续。
    const unquarantine = key.startsWith('darwin-')
      ? `# 去掉浏览器下载带来的隔离属性（com.apple.quarantine），否则 macOS 会拦下未公证的程序
if [ "$(uname -s)" = Darwin ]; then xattr -dr com.apple.quarantine "$(dirname "$0")" 2>/dev/null || true; fi
`
      : '';
    return {
      'install.sh': `#!/bin/sh
# Matriarch 服务端一键安装：在本目录运行 ./install.sh（参数见 README.txt，例如 ./install.sh --yes）
${unquarantine}cd "$(dirname "$0")" || exit 1
exec ./matriarch-server install "$@"
`,
    };
  }
  return {
    // cmd.exe 按本地代码页读批处理：只用 ASCII。没有参数（多半是双击运行）时结束前暂停，便于看清后台地址与成员安装命令。
    'install.cmd': crlf(`@echo off
rem Matriarch server one-click install. See README.txt for options, e.g. install.cmd --yes
setlocal
cd /d "%~dp0"
"%~dp0matriarch-server.exe" install %*
set MX_CODE=%ERRORLEVEL%
if "%~1"=="" pause
exit /b %MX_CODE%
`),
    'install.ps1': `﻿${crlf(`# Matriarch 服务端一键安装：在 PowerShell 里运行 .\\install.ps1（参数见 README.txt，例如 .\\install.ps1 --yes）
# 若提示"禁止运行脚本"，改为双击 install.cmd，或运行 powershell -ExecutionPolicy Bypass -File .\\install.ps1
Set-Location -LiteralPath $PSScriptRoot
& (Join-Path $PSScriptRoot 'matriarch-server.exe') install @args
exit $LASTEXITCODE
`)}`,
  };
}

const MAC_QUARANTINE_NOTE = `
  macOS 提示"无法打开 matriarch-server，因为无法验证开发者"时：
    本程序未经苹果公证。用浏览器下载的压缩包带有隔离属性（com.apple.quarantine），解压出的文件会继承它。
    ./install.sh 会先自动去掉本目录的隔离属性；如果仍被拦下（例如直接运行了 ./matriarch-server），任选其一：
      1. 在终端运行：xattr -dr com.apple.quarantine <本目录>   然后重新运行 ./install.sh
      2. 在访达里按住 Control 点按（或右键）matriarch-server，选择"打开"，在弹窗里再点"打开"；
         或到"系统设置 → 隐私与安全性"里点"仍要打开"。
    用 curl / wget 在终端下载的压缩包不带隔离属性，不会遇到这个问题。
`;

/** 安装包 README.txt（中文）。 */
export function bundleReadme(key: PlatformKey): string {
  const win = isWindowsKey(key);
  const exe = win ? 'matriarch-server.exe' : 'matriarch-server';
  const srv = 'matriarch-server';
  const text = `Matriarch 服务端 ${VERSION}（${key}）
团队知识库，成员和 Agent 共用：遇到过的问题与解法自动沉淀，下次遇到时自动出现。

本目录内容：
  ${exe}${' '.repeat(Math.max(1, 26 - exe.length))}服务端程序（内含管理后台网页）
  onnxruntime/              向量检索用的运行库
  clients/                  5 个平台的客户端，成员安装时从服务端下载这里的文件；请勿删除，
                            否则成员无法一键安装（只用到部分系统时，可删掉用不到的平台）
  安装程序会把以上内容复制到安装目录，安装完成后本目录可以删除（用 --prefix 把安装目录指定为本目录时除外）。

一、一键安装
  ${win ? '双击 install.cmd；或在 PowerShell 里运行 .\\install.ps1' : '在本目录运行 ./install.sh'}
  安装程序会问：端口（默认 8741）、成员访问地址（成员电脑能访问到的地址，如 http://192.168.1.10:8741）、是否开机自启。
  都有默认值，直接回车即可；加 --yes 则全部使用默认值、不提问。
  随后自动：检查环境 → 下载向量模型 → 注册系统服务并启动 → 打印后台地址、初始账号 admin / 7410 与成员安装命令。
  首次登录后台后请立即修改 admin 的密码。
${key.startsWith('darwin-') ? MAC_QUARANTINE_NOTE : ''}
  可选参数（${win ? 'install.cmd / .\\install.ps1' : './install.sh'} 后面跟参数，等同于 ${srv} install …）：
    --prefix <目录>            安装目录
    --port <端口>              服务端口（默认 8741）
    --public-url <地址>        成员访问地址，写进成员安装命令
    --data <目录>              数据目录（默认 <安装目录>/data）
    --autostart / --no-autostart   开机自启（不加时会询问）
    --system                   注册为系统级服务（需要管理员权限；默认只为当前用户注册）
    --yes                      不提问，全部使用默认值
    --model-dir <目录>         使用已经下载好的向量模型（离线部署，见第五节）
    --no-model                 不下载向量模型（检索退回纯关键词，之后可补）
    --hf-mirror <地址>         从镜像站下载向量模型，例如 https://hf-mirror.com

二、停止 / 启动 / 状态 / 开机自启 / 卸载（在安装目录运行，或使用完整路径${win ? '；PowerShell 里在当前目录运行要写成 .\\matriarch-server' : ''}）
  ${srv} status              查看运行状态
  ${srv} stop                停止
  ${srv} start               启动
  ${srv} restart             重启
  ${srv} autostart on|off    打开 / 关闭开机自启
  ${srv} config get|set      查看 / 修改配置（端口、成员访问地址等），修改后 restart 生效
  ${srv} doctor [--fix]      环境体检；--fix 自动修复能修的问题
  ${srv} logs                查看服务日志
  ${srv} version             查看版本
  ${srv} uninstall           卸载（停止并删除系统服务与程序，保留数据）
  ${srv} uninstall --purge   卸载并删除全部数据（不可恢复）

三、成员安装
  管理后台 → 成员与角色 → 「成员安装」卡片，复制命令发给成员（每个成员一行可复制预填账号的命令）：
    macOS / Linux 终端：  curl -fsSL "http://<服务端地址>:8741/install.sh?name=<账号>" | sh
    Windows PowerShell：  irm "http://<服务端地址>:8741/install.ps1?name=<账号>" | iex
  成员粘贴回车，输入一次密码即可（客户端装到用户目录并加入 PATH，自动登录并保存 Agent 档案）。
  之后成员在自己的仓库里运行：
    matriarch install            自动接入本机检测到的 Agent 工具，项目自动选择
    matriarch install trae       指定工具接入（matriarch install --list 查看全部：Claude Code、Codex、Gemini CLI、Qoder、
                                 DeepSeek Harness、Trae、WorkBuddy、Pi、Cursor、VS Code Copilot）
  客户端常用命令：
    matriarch doctor             体检
    matriarch setup              重新登录 / 切换服务端
    matriarch pause / resume     停止 / 恢复（暂停期间 Agent 照常工作，只是不读写团队记忆）
    matriarch self-uninstall     卸载客户端（加 --purge 同时删除本机的客户端数据）
    matriarch version            查看版本
  客户端程序在本目录的 clients/ 里（macOS、Linux、Windows 共 5 个），服务端从这里提供下载，请勿删除。

四、环境要求
  服务端：64 位 macOS / Linux / Windows。
    git：记忆 Git 镜像需要（不用镜像可不装）。
    claude 或 codex 命令行：模型配置选择"命令行"方式时用于生成与审查记忆（使用 API 方式则不需要）。
  客户端：git；Agent 工具 claude、codex 等至少一个。
  安装程序会检查这些环境并给出提示。

五、离线部署向量模型
  混合检索使用本地向量模型 Xenova/bge-small-zh-v1.5（q8 量化，约 25 MB），安装时默认自动下载。
  服务器不能访问 huggingface.co 时任选其一：
    1. 用镜像站：安装时加 --hf-mirror https://hf-mirror.com
    2. 手动拷贝：在能上网的电脑上从 https://huggingface.co/Xenova/bge-small-zh-v1.5 下载
         config.json、tokenizer.json、tokenizer_config.json、onnx/model_quantized.onnx
       按原目录结构放到 <目录>/Xenova/bge-small-zh-v1.5/ 下，安装时加 --model-dir <目录>；
       或者装好后放到 <数据目录>/models/Xenova/bge-small-zh-v1.5/ 再 restart。
  没有模型时服务照常运行，检索退回纯关键词。
  可选重排模型（后台「设置」里的重排开关，默认关闭）：只有管理员开启后才需要 Xenova/bge-reranker-base（q8，约 280 MB），不随安装自动下载。
    按同样的文件结构（config.json、tokenizer.json、tokenizer_config.json、onnx/model_quantized.onnx）放到
    <数据目录>/models/Xenova/bge-reranker-base/（或 MATRIARCH_EMBED_MODEL_DIR 指定的目录下）；MATRIARCH_RERANK_MODEL 可换模型名。
    模型缺失时检索保持原排序，后台设置页会显示状态与应放置的路径。
  onnxruntime/ 目录是向量模型的运行库，必须与 ${exe} 放在一起（安装程序会一并复制）。
`;
  return win ? `﻿${crlf(text)}` : text;
}

// ── 打包 ──

/** tar.gz（系统 tar；保留可执行位）。macOS 的 bsdtar 不写 AppleDouble 与扩展属性，免得 Linux 上解包时报警告。 */
export function tarGz(cwd: string, name: string, out: string): void {
  const bsd = Bun.spawnSync(['tar', '--version']).stdout.toString().includes('bsdtar');
  const flags = bsd ? ['--no-xattrs', '--no-mac-metadata'] : ['--owner=0', '--group=0'];
  rmSync(out, { force: true });
  const p = Bun.spawnSync(['tar', ...flags, '-czf', out, '-C', cwd, name], { env: { ...process.env, COPYFILE_DISABLE: '1' }, stderr: 'pipe' });
  if (p.exitCode !== 0) throw new Error(`打包失败（tar）：${p.stderr.toString()}`);
}

function walk(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(dir, r));
    else out.push(r);
  }
  return out;
}

function dosTime(d: Date): { time: number; date: number } {
  const y = Math.max(1980, d.getFullYear());
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2), date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}

/**
 * zip（纯 TS，无外部依赖）：deflate 压缩，UTF-8 文件名，记录 Unix 权限。单个压缩包须小于 4 GB（不写 Zip64）。
 * 不用系统 zip 命令：很多 Linux 构建机没有装。
 */
export async function writeZip(cwd: string, name: string, out: string): Promise<void> {
  rmSync(out, { force: true });
  const fd = openSync(out, 'w');
  const central: Buffer[] = [];
  let offset = 0;
  const write = (b: Buffer) => {
    writeSync(fd, b);
    offset += b.length;
  };
  try {
    const files = walk(join(cwd, name)).map((r) => `${name}/${r}`);
    for (const path of files) {
      const full = join(cwd, path);
      const st = statSync(full);
      const data = readFileSync(full);
      const deflated = deflateRawSync(data, { level: 6 });
      const useDeflate = deflated.length < data.length;
      const body = useDeflate ? deflated : data;
      const crc = Bun.hash.crc32(data) >>> 0;
      const nameBuf = Buffer.from(path, 'utf8');
      const { time, date } = dosTime(st.mtime);
      if (offset + 30 + nameBuf.length + body.length > 0xffffffff) throw new Error('zip 超过 4 GB（不支持 Zip64）');
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4); // version needed
      local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
      local.writeUInt16LE(useDeflate ? 8 : 0, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(body.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);
      const headerOffset = offset;
      write(local);
      write(nameBuf);
      write(body);
      const cen = Buffer.alloc(46);
      cen.writeUInt32LE(0x02014b50, 0);
      cen.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix
      cen.writeUInt16LE(20, 6);
      cen.writeUInt16LE(0x0800, 8);
      cen.writeUInt16LE(useDeflate ? 8 : 0, 10);
      cen.writeUInt16LE(time, 12);
      cen.writeUInt16LE(date, 14);
      cen.writeUInt32LE(crc, 16);
      cen.writeUInt32LE(body.length, 20);
      cen.writeUInt32LE(data.length, 24);
      cen.writeUInt16LE(nameBuf.length, 28);
      cen.writeUInt32LE((((st.mode & 0o777) | 0o100000) << 16) >>> 0, 38); // 外部属性：Unix 普通文件 + 权限
      cen.writeUInt32LE(headerOffset, 42);
      central.push(cen, nameBuf);
    }
    const cdStart = offset;
    for (const b of central) write(b);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(offset - cdStart, 12);
    end.writeUInt32LE(cdStart, 16);
    write(end);
  } finally {
    closeSync(fd);
  }
}

export async function sha256File(path: string): Promise<string> {
  const h = new Bun.CryptoHasher('sha256');
  const reader = Bun.file(path).stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    h.update(value);
  }
  return h.digest('hex');
}

// ── 编译 ──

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

async function compile(root: string, entry: string, file: string, server: boolean, target?: string): Promise<void> {
  rmSync(file, { force: true });
  const result = await Bun.build({
    entrypoints: [join(root, entry)],
    compile: target ? { outfile: file, target: target as Bun.Build.CompileTarget } : { outfile: file },
    minify: true,
    plugins: server ? [stubSharp] : [],
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error(`构建失败：${entry}${target ? `（${target}）` : ''}`);
  }
}

function ortBinDir(root: string, ort: { platform: string; arch: string }): string {
  const transformersDir = dirname(Bun.resolveSync('@huggingface/transformers/package.json', join(root, 'apps/server')));
  return join(dirname(Bun.resolveSync('onnxruntime-node/package.json', transformersDir)), 'bin', 'napi-v3', ort.platform, ort.arch);
}

export async function build(target: BuildTarget, root = resolve(import.meta.dir, '..')): Promise<BuildPlan> {
  const plan = buildPlan(target, root);
  mkdirSync(plan.outDir, { recursive: true });
  for (const t of plan.executables) await compile(root, t.entry, join(plan.outDir, t.outfile), t.server, plan.compileTarget);

  // 混合检索：单文件产物无法携带 onnxruntime 的原生动态库，放到 <产物目录>/onnxruntime/，服务端启动时按绝对路径预加载
  // （Windows：onnxruntime.dll 与 DirectML.dll，来自 onnxruntime-node 包自带的 win32-x64 预编译库）
  const ortBin = ortBinDir(root, plan.ort);
  const ortOut = join(plan.outDir, 'onnxruntime');
  rmSync(ortOut, { recursive: true, force: true });
  mkdirSync(ortOut, { recursive: true });
  for (const f of readdirSync(ortBin)) if (!f.endsWith('.node')) cpSync(join(ortBin, f), join(ortOut, f));

  // 成员一键安装：服务端从可执行文件旁的 clients/ 提供下载
  if (plan.clientCopy) {
    const dest = join(plan.outDir, plan.clientCopy.to);
    mkdirSync(dirname(dest), { recursive: true });
    rmSync(dest, { force: true });
    copyFileSync(join(plan.outDir, plan.clientCopy.from), dest, constants.COPYFILE_FICLONE); // APFS / btrfs 上写时复制，不占额外空间
  }

  writeFileSync(join(plan.outDir, 'README.txt'), plan.readme);
  return plan;
}

/**
 * Bun 交叉编译 macOS 目标时把代码追加进运行时，原签名随之失效（arm64 的 macOS 拒绝运行签名无效的程序）。
 * 在 macOS 构建机上对 darwin 目标重新做 ad-hoc 签名；其他构建机上没有 codesign，只能给出警告。
 */
export function shouldAdhocSign(key: PlatformKey, hostPlatform: string): boolean {
  return key.startsWith('darwin-') && hostPlatform === 'darwin';
}

function adhocSign(key: PlatformKey, file: string, log: (s: string) => void): void {
  if (!key.startsWith('darwin-')) return;
  if (!shouldAdhocSign(key, process.platform)) {
    log(`警告：不在 macOS 上构建，${file} 未重新签名；请在 macOS 上运行 codesign --force --sign - <文件>`);
    return;
  }
  if (Bun.spawnSync(['codesign', '-v', file], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0) return;
  const p = Bun.spawnSync(['codesign', '--force', '--sign', '-', file], { stdout: 'ignore', stderr: 'pipe' });
  if (p.exitCode !== 0) throw new Error(`ad-hoc 签名失败：${file}：${p.stderr.toString()}`);
}

/** 硬链接（不占额外磁盘）；跨文件系统等失败时复制。 */
function linkOrCopy(from: string, to: string): void {
  try {
    linkSync(from, to);
  } catch {
    copyFileSync(from, to);
  }
}

export async function release(platforms: readonly PlatformKey[], root = resolve(import.meta.dir, '..'), log: (s: string) => void = console.log): Promise<ReleasePlan> {
  const plan = releasePlan(root, platforms);
  rmSync(plan.releaseDir, { recursive: true, force: true });
  mkdirSync(plan.clientsDir, { recursive: true });

  for (const c of plan.clients) {
    log(`编译客户端 ${c.key}…`);
    await compile(root, CLIENT_ENTRY, c.outfile, false, c.target);
    adhocSign(c.key, c.outfile, log);
  }

  const sums: string[] = [];
  for (const b of plan.bundles) {
    log(`组装服务端安装包 ${b.name}…`);
    mkdirSync(b.dir, { recursive: true });
    await compile(root, SERVER_ENTRY, join(b.dir, b.server), true, b.target);
    adhocSign(b.key, join(b.dir, b.server), log);

    const ortBin = ortBinDir(root, b.ort);
    const ortFiles = ortLibFiles(b.ort.platform, readdirSync(ortBin));
    if (ortFiles.length === 0) throw new Error(`onnxruntime-node 里没有 ${b.ort.platform}/${b.ort.arch} 的动态库`);
    mkdirSync(join(b.dir, 'onnxruntime'));
    for (const f of ortFiles) copyFileSync(join(ortBin, f), join(b.dir, 'onnxruntime', f)); // copyFileSync 跟随符号链接

    mkdirSync(join(b.dir, 'clients'));
    for (const c of plan.clients) linkOrCopy(c.outfile, join(b.dir, 'clients', clientFileName(c.key)));

    for (const [f, text] of Object.entries(wrapperFiles(b.key))) {
      writeFileSync(join(b.dir, f), text);
      if (f.endsWith('.sh')) chmodSync(join(b.dir, f), 0o755);
    }
    for (const [f, text] of Object.entries(bundleDocs(root, b.key))) writeFileSync(join(b.dir, f), text);
    if (!isWindowsKey(b.key)) chmodSync(join(b.dir, b.server), 0o755);

    log(`打包 ${b.archive}…`);
    if (isWindowsKey(b.key)) await writeZip(plan.releaseDir, b.name, b.archive);
    else tarGz(plan.releaseDir, b.name, b.archive);
    sums.push(`${await sha256File(b.archive)}  ${b.archive.slice(plan.releaseDir.length + 1)}`);
  }
  writeFileSync(plan.sums, `${sums.join('\n')}\n`);
  removeStaging(plan);
  return plan;
}

/** 安装包里的说明文件：中文 README 与许可证（Apache 2.0 要求再分发时附上许可证全文）。 */
export function bundleDocs(root: string, key: PlatformKey): Record<string, string> {
  return { 'README.txt': bundleReadme(key), LICENSE: readFileSync(join(root, 'LICENSE'), 'utf8') };
}

/** 打包完成后只保留压缩包与 SHA256SUMS.txt：删除各平台的解压目录和客户端暂存目录（内容都已在压缩包里）。 */
export function removeStaging(plan: ReleasePlan): void {
  for (const b of plan.bundles) rmSync(b.dir, { recursive: true, force: true });
  rmSync(plan.clientsDir, { recursive: true, force: true });
}

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const root = resolve(import.meta.dir, '..');
  try {
    const args = parseBuildArgs(argv);
    // 交叉编译会下载目标平台的 Bun 运行时：缓存目录在进程启动时确定，未设置时带上项目内缓存目录重新运行
    if (args.mode !== 'native' && !process.env.BUN_INSTALL_CACHE_DIR) {
      const p = Bun.spawnSync([process.execPath, import.meta.path, ...argv], { env: cacheEnv(process.env, root) as Record<string, string>, stdio: ['inherit', 'inherit', 'inherit'] });
      process.exit(p.exitCode ?? 1);
    }
    if (args.mode === 'release') {
      const plan = await release(args.platforms, root);
      console.log('已生成发布包：');
      for (const b of plan.bundles) console.log(`  ${b.archive}（${mb(statSync(b.archive).size)}）`);
      console.log(`  ${plan.sums}`);
    } else {
      const plan = await build(args.mode, root);
      console.log(`已构建：${plan.executables.map((t) => join(plan.outDir, t.outfile)).join('、')}`);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
