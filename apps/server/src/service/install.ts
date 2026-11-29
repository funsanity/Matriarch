/** `matriarch-server install`：问答 → 环境检查 + 下载向量模型 →（重新安装时停止旧服务）复制程序文件 → 写 server.json → 注册系统服务并启动 → 打印摘要。 */
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { VERSION } from '@matriarch/shared/version';
import { DEFAULT_PORT, isValidPort, readServerJson, writeServerJson, type ServerJson } from '../config';
import { backendFor, commandPath, dataDirProblem, no, portOf, specFor, yes, type CliDeps, type Installation } from './common';
import { formatChecks, runChecks, type CheckResult } from './doctor';
import { modelEndpoints } from './model';
import { findFreePort } from './net';
import * as p from 'node:path';
import { defaultLabel, defaultPrefix, isMatriarchPrefix, layout } from './paths';
import { ServiceError, type Scope, type ServiceSpec } from './types';

export interface InstallFlags {
  prefix?: string;
  port?: string;
  'public-url'?: string;
  data?: string;
  autostart?: boolean;
  'no-autostart'?: boolean;
  system?: boolean;
  yes?: boolean;
  'model-dir'?: string;
  'no-model'?: boolean;
  'hf-mirror'?: string;
  label?: string;
}

const MAX_TRIES = 5;

export function normalizeUrl(raw: string): string | null {
  const s = raw.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+/i.test(s)) return null;
  try {
    new URL(s);
    return s;
  } catch {
    return null;
  }
}

export function employeeCommands(publicUrl: string): { unix: string; windows: string } {
  return { unix: `curl -fsSL "${publicUrl}/install.sh" | sh`, windows: `irm "${publicUrl}/install.ps1" | iex` };
}

/**
 * 端口问答。端口"可用"= 空闲，或正被本安装自己的旧服务占用（重新安装时稍后会停止它）。
 * 新安装：默认值被占用时建议下一个空闲端口。已有安装：默认值始终是原端口——员工档案都指向原访问地址，
 * 不会自动换端口；原端口被其他程序占用时 --yes 直接失败，问答时提示后重问。
 */
async function choosePort(
  deps: CliDeps,
  flags: InstallFlags,
  existing: ServerJson | null,
  interactive: boolean,
  ours: (port: number) => Promise<boolean>,
): Promise<number | null> {
  const free = deps.probes.portFree;
  const usable = async (n: number) => (await free(n)) || (await ours(n));
  if (flags.port !== undefined) {
    const n = Number(flags.port);
    if (!isValidPort(n)) {
      deps.err(`端口无效：${flags.port}（应为 1–65535 之间的整数）`);
      return null;
    }
    if (!(await usable(n))) {
      const next = await findFreePort(n + 1, free);
      deps.err(`端口 ${n} 已被占用${next ? `，可改用：--port ${next}` : ''}`);
      return null;
    }
    return n;
  }
  let def = existing ? portOf(existing) : DEFAULT_PORT;
  if (!(await usable(def))) {
    if (existing) {
      const msg =
        `端口 ${def}（现有安装使用的端口）被其他程序占用。员工的档案都指向 ${existing.publicUrl ?? `端口 ${def}`}，` +
        '换端口后他们需要重新运行 matriarch setup --server <新地址>';
      if (!interactive) {
        deps.err(`${msg}。请先释放该端口后重新安装；确实要换端口请用 --port <端口> 明确指定`);
        return null;
      }
      deps.out(`${msg}。请先释放该端口后直接回车重试，或输入新端口`);
    } else {
      const next = await findFreePort(def + 1, free);
      if (!next) {
        deps.err(`端口 ${def} 已被占用，且附近没有空闲端口，请用 --port 指定`);
        return null;
      }
      deps.out(`端口 ${def} 已被占用，建议使用 ${next}`);
      def = next;
    }
  }
  if (!interactive) return def;
  for (let i = 0; i < MAX_TRIES; i++) {
    const a = (await deps.prompt(`服务端口 [${def}]：`)).trim();
    const n = a ? Number(a) : def;
    if (!isValidPort(n)) {
      deps.out('请输入 1–65535 之间的整数');
      continue;
    }
    if (!(await usable(n))) {
      deps.out(`端口 ${n} 已被占用，请换一个`);
      continue;
    }
    return n;
  }
  deps.err('多次输入无效，安装已取消');
  return null;
}

async function choosePublicUrl(deps: CliDeps, flags: InstallFlags, existing: ServerJson | null, port: number, interactive: boolean): Promise<string | null> {
  if (flags['public-url'] !== undefined) {
    const u = normalizeUrl(flags['public-url']);
    if (!u) deps.err(`员工访问地址无效：${flags['public-url']}（应以 http:// 或 https:// 开头）`);
    return u;
  }
  const def = existing?.publicUrl && existing.port === port ? existing.publicUrl : `http://${deps.lanIp() ?? 'localhost'}:${port}`;
  if (!interactive) return def;
  for (let i = 0; i < MAX_TRIES; i++) {
    const a = (await deps.prompt(`员工访问地址（同事的电脑用它连接服务端）[${def}]：`)).trim();
    if (!a) return def;
    const u = normalizeUrl(a);
    if (u) return u;
    deps.out('地址应以 http:// 或 https:// 开头，例如 http://192.168.1.10:8741');
  }
  deps.err('多次输入无效，安装已取消');
  return null;
}

async function chooseAutostart(deps: CliDeps, flags: InstallFlags, existing: ServerJson | null, interactive: boolean): Promise<boolean> {
  if (flags.autostart) return true;
  if (flags['no-autostart']) return false;
  const def = existing?.autostart ?? true;
  if (!interactive) return def;
  for (let i = 0; i < MAX_TRIES; i++) {
    const a = await deps.prompt(`开机自动启动？${def ? '[Y/n]' : '[y/N]'}：`);
    if (!a.trim()) return def;
    if (yes(a)) return true;
    if (no(a)) return false;
    deps.out('请回答 y 或 n');
  }
  return def;
}

/** 从安装包目录复制可执行文件、onnxruntime/、clients/ 到安装目录。 */
function copyPayload(deps: CliDeps, prefix: string): void {
  const L = layout(deps.os, prefix);
  if (deps.devEntry) {
    deps.out(`开发模式（bun 运行源码）：不复制可执行文件，服务将以 ${deps.execPath} ${deps.devEntry} 运行`);
    return;
  }
  const src = p.dirname(deps.execPath);
  if (p.resolve(src) === p.resolve(prefix)) {
    deps.out('就地安装：程序文件已在安装目录中');
    return;
  }
  mkdirSync(prefix, { recursive: true });
  // 先删除再复制（新文件）：macOS 上原地覆盖已签名的可执行文件会被内核按旧签名缓存杀掉
  rmSync(L.exe, { force: true });
  copyFileSync(deps.execPath, L.exe);
  if (deps.os !== 'win32') chmodSync(L.exe, 0o755);
  for (const [name, dest] of [
    ['onnxruntime', L.onnxruntime],
    ['clients', L.clients],
  ] as const) {
    const from = p.join(src, name);
    if (!existsSync(from)) {
      deps.out(
        name === 'clients'
          ? '⚠ 安装包里没有 clients/ 目录：员工安装命令暂不可用（下载员工端会返回 CLIENT_NOT_BUILT）'
          : '⚠ 安装包里没有 onnxruntime/ 目录：语义检索不可用，检索退回纯关键词',
      );
      continue;
    }
    rmSync(dest, { recursive: true, force: true });
    cpSync(from, dest, { recursive: true });
  }
  deps.out(`已复制程序文件到 ${prefix}`);
}

export async function cmdInstall(flags: InstallFlags, deps: CliDeps): Promise<number> {
  const scope: Scope = flags.system ? 'system' : 'user';
  if (scope === 'system' && deps.os !== 'win32' && !deps.isRoot) {
    deps.err('--system 需要 root 权限，请用：sudo env PATH="$PATH" ./install.sh --system');
    return 1;
  }
  if (scope === 'user' && deps.os !== 'win32' && deps.isRoot) {
    deps.err('请不要用 sudo 安装用户级服务（会装进 root 的主目录、以 root 运行）。直接运行 ./install.sh；需要开机即启动、不必登录的系统级服务请加 --system');
    return 1;
  }
  if (flags.label !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,99}$/.test(flags.label)) {
    deps.err(`服务名无效：${flags.label}（只能包含字母、数字、. _ @ -）`);
    return 1;
  }
  const prefix = p.resolve(flags.prefix ?? defaultPrefix(deps.os, scope, deps.env, deps.home));
  const L = layout(deps.os, prefix);
  // 安装、卸载会整个替换 / 删除安装目录里的 onnxruntime/、clients/、logs/，所以安装目录必须是 Matriarch 专用的
  const home = p.resolve(deps.home);
  const badPrefix =
    prefix === p.parse(prefix).root ? '不能是文件系统根目录' : prefix === home ? '不能是主目录' : !isMatriarchPrefix(prefix) ? '里已有其他内容' : null;
  if (badPrefix) {
    deps.err(
      `安装目录 ${prefix} ${badPrefix}：安装和卸载会替换、删除其中的 onnxruntime、clients、logs 等目录。` +
        `请用 --prefix 指定一个新的或空的目录（默认 ${defaultPrefix(deps.os, scope, deps.env, deps.home)}）`,
    );
    return 1;
  }
  const existing = existsSync(L.config) ? readServerJson(L.config) : null;
  const dataDir = p.resolve(flags.data ?? existing?.dataDir ?? L.data);
  const dataProblem = dataDirProblem(deps, dataDir);
  if (dataProblem) {
    deps.err(`${dataProblem}（--data <目录>）`);
    return 1;
  }
  const interactive = !flags.yes && deps.isTTY;
  const backend = backendFor(deps);

  deps.out(`Matriarch 服务端安装（版本 ${VERSION}）`);
  deps.out(`安装目录：${prefix}`);
  // 重新安装：旧服务在问答与环境检查都通过之后、复制程序文件之前才停止；之后任何一步失败都会恢复它
  const old = existing ? specFor(deps, { prefix, configPath: L.config, cfg: existing }) : null;
  let oldRunning = false;
  if (old) {
    deps.out('检测到已有安装：沿用原配置作为默认值，程序文件将被更新（数据保留）');
    try {
      oldRunning = backend.status(old).running;
    } catch (err) {
      deps.out(`⚠ 无法查询旧服务状态：${(err as Error).message}`);
    }
  }
  /** 端口正被本安装自己的旧服务占用（原端口上有 Matriarch 在响应）：停止旧服务后即可用。 */
  const ours = async (n: number) => !!existing && n === portOf(existing) && (await deps.alive(n));
  if (interactive) deps.out('直接回车使用方括号里的默认值。');

  const port = await choosePort(deps, flags, existing, interactive, ours);
  if (port === null) return 1;
  const publicUrl = await choosePublicUrl(deps, flags, existing, port, interactive);
  if (publicUrl === null) return 1;
  const autostart = await chooseAutostart(deps, flags, existing, interactive);

  const env: Record<string, string> = { ...existing?.env, PATH: deps.env.PATH ?? existing?.env?.PATH ?? '' };
  if (flags['model-dir']) env.MATRIARCH_EMBED_MODEL_DIR = p.resolve(flags['model-dir']);
  const modelDir = env.MATRIARCH_EMBED_MODEL_DIR ?? p.join(dataDir, 'models');
  const cfg: ServerJson = { port, publicUrl, dataDir, autostart, label: flags.label ?? existing?.label ?? defaultLabel(deps.os), scope, env };
  let runAsUser: string | undefined;
  if (scope === 'system' && deps.os !== 'win32') {
    runAsUser = deps.env.SUDO_USER || existing?.user || deps.user;
    if (runAsUser === 'root') deps.out('⚠ 服务将以 root 身份运行（没有检测到 SUDO_USER）。模型 CLI 的登录信息需在 root 的主目录下。');
    cfg.user = runAsUser;
    const home = deps.resolveUserHome(runAsUser);
    if (home) env.HOME = home;
  }
  // 环境检查 + 向量模型：在停止旧服务之前做，失败时旧服务不受影响。
  // 此时程序文件还没复制，onnxruntime 按安装包目录检查（随后原样复制到安装目录）
  const binDir = deps.devEntry ? prefix : p.dirname(deps.execPath);
  const command = commandPath(deps, prefix);
  const probes = { ...deps.probes, matriarchOnPort: async (n: number) => (await ours(n)) || (await deps.probes.matriarchOnPort(n)) };
  const input = { os: deps.os, port, dataDir, modelDir, pathEnv: env.PATH ?? '', binDir, devMode: !!deps.devEntry, skipModel: !!flags['no-model'], command };
  let results: CheckResult[] = await runChecks(input, probes);
  const model = results.find((r) => r.id === 'model');
  if (model?.fixable && !results.some((r) => r.level === 'fail')) {
    deps.out('下载向量模型（约 25 MB，用于语义检索）…');
    const r = await deps.download({ modelDir, endpoints: modelEndpoints({ mirror: flags['hf-mirror'], env: deps.env }), log: deps.out });
    if (r.ok) deps.out(`✓ 向量模型已下载（来源 ${r.endpoint}）`);
    else deps.out(`⚠ ${r.error}。服务仍可运行，检索暂用纯关键词。`);
    results = await runChecks(input, probes);
  }
  deps.out('');
  deps.out(formatChecks(results));
  if (results.some((r) => r.level === 'fail')) {
    deps.err('请先修复上面标 ✗ 的项目，再重新运行安装。');
    return 1;
  }

  // 问答与检查都已通过：停止旧服务 → 复制程序文件 → 写配置 → 注册并启动。
  // 停止旧服务之后任何一步失败，都恢复原 server.json 并重新启动原服务，不让生产环境停在半路
  const origConfig = existing ? readFileSync(L.config, 'utf8') : null;
  const labelChanged = !!old && cfg.label !== old.label;
  let touched = false;
  let spec: ServiceSpec | null = null;
  const restore = () => {
    if (!old || !touched) return;
    try {
      if (origConfig !== null) writeFileSync(L.config, origConfig);
      if (spec) {
        try {
          backend.stop(spec);
          if (labelChanged) backend.unregister(spec);
        } catch {
          // 新服务可能根本没注册成功
        }
      }
      if (spec || labelChanged) for (const w of backend.register(old)) deps.out(`⚠ ${w}`);
      if (oldRunning) backend.start(old);
      deps.err(oldRunning ? '安装未完成：已恢复原配置并重新启动原服务' : '安装未完成：已恢复原配置');
    } catch (err) {
      deps.err(`⚠ 未能恢复原服务：${(err as Error).message}。请修复后运行：${command} start`);
    }
  };
  const apply = async (): Promise<number> => {
    if (old && oldRunning) {
      deps.out('正在停止旧服务…');
      touched = true;
      try {
        backend.stop(old);
      } catch (err) {
        deps.out(`⚠ 停止旧服务失败：${(err as Error).message}`);
      }
    }
    if (old && labelChanged) {
      deps.out(`服务名改为 ${cfg.label}：注销旧服务 ${old.label}`);
      touched = true;
      try {
        backend.unregister(old);
      } catch (err) {
        deps.out(`⚠ 注销旧服务失败：${(err as Error).message}`);
      }
    }
    copyPayload(deps, prefix);
    writeServerJson(L.config, cfg);
    mkdirSync(L.logs, { recursive: true });
    deps.out(`已写入配置 ${L.config}`);
    if (runAsUser && runAsUser !== 'root') {
      // 系统级：数据与日志目录交给运行用户（开头已确认数据目录是新的、空的或 Matriarch 自己的，不会波及无关文件）
      const r = deps.run(['chown', '-R', runAsUser, dataDir, L.logs]);
      if (r.code !== 0) deps.out(`⚠ 无法把 ${dataDir} 交给用户 ${runAsUser}：${r.stderr.trim()}`);
    }

    // 注册系统服务并启动（不论是否开机自启，现在都启动）
    const inst: Installation = { prefix, configPath: L.config, cfg };
    spec = specFor(deps, inst);
    deps.out('');
    deps.out(`注册系统服务（${backend.kind}：${spec.label}）并启动…`);
    try {
      for (const w of backend.register(spec)) deps.out(`⚠ ${w}`);
      backend.start(spec);
    } catch (err) {
      if (!(err instanceof ServiceError)) throw err;
      deps.err(err.message);
      if (!touched) {
        deps.err(`程序文件与配置已就绪，可修复后运行：${command} start`);
        deps.err(`也可以不注册系统服务，直接在前台运行：${command} serve --config ${/\s/.test(L.config) ? `"${L.config}"` : L.config}`);
      }
      return 1;
    }
    if (!(await deps.waitHealthy(port, 60_000))) {
      deps.err(`服务已注册，但 60 秒内没有响应。查看日志：${command} logs（日志文件 ${L.log}）`);
      return 1;
    }
    return 0;
  };
  let code: number;
  try {
    code = await apply();
  } catch (err) {
    restore();
    throw err;
  }
  if (code !== 0) {
    restore();
    return code;
  }
  const cmds = employeeCommands(publicUrl);
  deps.out('');
  deps.out('✓ 安装完成，服务已启动');
  deps.out(`  后台地址：${publicUrl}`);
  deps.out('  初始账号：admin / 7410（首次登录后修改密码）');
  deps.out('  员工安装命令（发给同事，在终端粘贴回车；后台「成员」页有带账号的命令）：');
  deps.out(`    macOS / Linux：${cmds.unix}`);
  deps.out(`    Windows（PowerShell）：${cmds.windows}`);
  deps.out(`  开机自启：${autostart ? `已开启（关闭：${command} autostart off）` : `未开启（开启：${command} autostart on）`}`);
  deps.out(`  数据目录：${dataDir}`);
  deps.out(`  日志：${L.log}`);
  deps.out('  管理命令：');
  for (const [c, what] of [
    ['status', '查看状态'],
    ['stop', '停止'],
    ['start', '启动'],
    ['restart', '重启'],
    ['logs', '查看日志'],
    ['autostart on|off', '开关开机自启'],
    ['config set port <端口>', '修改配置（port / publicUrl / dataDir）'],
    ['doctor', '环境检查'],
    ['uninstall', '卸载（数据默认保留）'],
  ] as const)
    deps.out(`    ${command} ${c.padEnd(24)}${what}`);
  return 0;
}
