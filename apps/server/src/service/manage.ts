/** 管理命令：status / start / stop / restart / autostart / config / doctor / logs / uninstall。 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { VERSION } from '@matriarch/shared/version';
import { isValidPort, loadServerConfig, writeServerJson, type ServerJson } from '../config';
import { backendFor, commandPath, dataDirProblem, locate, NOT_INSTALLED, portOf, specFor, yes, type CliDeps, type Installation } from './common';
import { formatChecks, runChecks } from './doctor';
import { normalizeUrl } from './install';
import { modelEndpoints } from './model';
import * as p from 'node:path';
import { isMatriarchDataDir, layout, OWNED_FILES } from './paths';
import { ServiceError } from './types';

/**
 * 找到安装；mutate=true 的命令（改服务状态或定义）还要求权限与安装作用域一致：
 * 用户级安装用 sudo 会操作 root 的服务域，系统级安装不用 sudo 写不了系统目录。
 */
function need(deps: CliDeps, prefix?: string, mutate = false): Installation | null {
  const inst = locate(deps, prefix);
  if (!inst) {
    deps.err(NOT_INSTALLED);
    return null;
  }
  if (mutate && deps.os !== 'win32') {
    const scope = inst.cfg.scope ?? 'user';
    if (scope === 'user' && deps.isRoot) {
      deps.err('这是用户级安装，请不要用 sudo 运行管理命令（直接以安装时的用户运行）');
      return null;
    }
    if (scope === 'system' && !deps.isRoot) {
      deps.err(`这是系统级安装，请用 sudo 运行：sudo ${commandPath(deps, inst.prefix)} …`);
      return null;
    }
  }
  return inst;
}

/** 把 ServiceError 转成中文错误输出与退出码 1。 */
async function guarded(deps: CliDeps, fn: () => Promise<number> | number): Promise<number> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ServiceError) {
      deps.err(err.message);
      return 1;
    }
    throw err;
  }
}

export async function cmdStatus(deps: CliDeps, prefix?: string): Promise<number> {
  const inst = need(deps, prefix);
  if (!inst) return 1;
  return guarded(deps, async () => {
    const backend = backendFor(deps);
    const spec = specFor(deps, inst);
    const st = backend.status(spec);
    const port = portOf(inst.cfg);
    const running = st.running || (await deps.alive(port));
    if (!st.running && running) deps.out(`（服务管理器未报告运行，但端口 ${port} 上有 Matriarch 在响应：可能是手动前台运行的实例）`);
    const L = layout(deps.os, inst.prefix);
    const cfg = loadServerConfig({}, inst.cfg);
    deps.out(`Matriarch 服务端 ${VERSION}`);
    deps.out(`  状态：${running ? `运行中${st.pid ? `（PID ${st.pid}）` : ''}` : st.registered ? '已停止' : '未注册系统服务（运行 install 重新注册）'}`);
    deps.out(`  端口：${port}`);
    deps.out(`  访问地址：${cfg.publicUrl}`);
    deps.out(`  开机自启：${spec.autostart ? '开' : '关'}`);
    deps.out(`  数据目录：${cfg.dataDir}`);
    deps.out(`  安装目录：${inst.prefix}`);
    deps.out(`  日志：${L.log}`);
    deps.out(`  系统服务：${backend.kind} ${spec.label}（${backend.definitionPath(spec)}，${spec.scope === 'system' ? '系统级' : '用户级'}）`);
    return 0;
  });
}

/** refresh：启动前按当前 server.json 重新生成服务定义（服务未运行时才做，避免打断运行中的实例）。 */
async function startInner(deps: CliDeps, inst: Installation, refresh: boolean): Promise<number> {
  const backend = backendFor(deps);
  const spec = specFor(deps, inst);
  const st = backend.status(spec);
  if (!st.registered || (refresh && !st.running)) {
    if (!st.registered) deps.out('系统服务定义不存在，重新注册…');
    for (const w of backend.register(spec)) deps.out(`⚠ ${w}`);
  }
  backend.start(spec);
  const port = portOf(inst.cfg);
  if (await deps.waitHealthy(port, 30_000)) {
    deps.out(`✓ 已启动：${loadServerConfig({}, inst.cfg).publicUrl}`);
    return 0;
  }
  deps.err(`已发出启动命令，但 30 秒内没有响应。查看日志：${commandPath(deps, inst.prefix)} logs`);
  return 1;
}

function stopInner(deps: CliDeps, inst: Installation): void {
  backendFor(deps).stop(specFor(deps, inst));
}

export async function cmdStart(deps: CliDeps, prefix?: string): Promise<number> {
  const inst = need(deps, prefix, true);
  if (!inst) return 1;
  return guarded(deps, () => startInner(deps, inst, true));
}

export async function cmdStop(deps: CliDeps, prefix?: string): Promise<number> {
  const inst = need(deps, prefix, true);
  if (!inst) return 1;
  return guarded(deps, () => {
    stopInner(deps, inst);
    deps.out('✓ 已停止');
    if (inst.cfg.autostart ?? true) deps.out(`  开机自启仍为开启：下次${inst.cfg.scope === 'system' ? '开机' : '登录'}时会自动启动（关闭：${commandPath(deps, inst.prefix)} autostart off）`);
    return 0;
  });
}

export async function cmdRestart(deps: CliDeps, prefix?: string): Promise<number> {
  const inst = need(deps, prefix, true);
  if (!inst) return 1;
  return guarded(deps, () => {
    stopInner(deps, inst);
    return startInner(deps, inst, true);
  });
}

export async function cmdAutostart(deps: CliDeps, arg: string | undefined, prefix?: string): Promise<number> {
  const inst = need(deps, prefix, arg !== undefined);
  if (!inst) return 1;
  if (arg === undefined) {
    deps.out(`开机自启：${(inst.cfg.autostart ?? true) ? '开' : '关'}`);
    return 0;
  }
  if (arg !== 'on' && arg !== 'off') {
    deps.err('用法：autostart on|off');
    return 2;
  }
  return guarded(deps, () => {
    const cfg: ServerJson = { ...inst.cfg, autostart: arg === 'on' };
    writeServerJson(inst.configPath, cfg);
    for (const w of backendFor(deps).setAutostart(specFor(deps, { ...inst, cfg }))) deps.out(`⚠ ${w}`);
    deps.out(arg === 'on' ? `✓ 已开启开机自启（${inst.cfg.scope === 'system' ? '开机' : '登录'}后自动启动）` : '✓ 已关闭开机自启（当前运行状态不变）');
    return 0;
  });
}

const CONFIG_KEYS = ['port', 'publicUrl', 'dataDir'] as const;

export async function cmdConfig(deps: CliDeps, args: string[], prefix?: string): Promise<number> {
  const inst = need(deps, prefix, args[0] === 'set');
  if (!inst) return 1;
  const [action = 'get', key, value] = args;
  const eff = loadServerConfig({}, inst.cfg);
  const current: Record<string, string> = {
    port: String(eff.port),
    publicUrl: eff.publicUrl,
    dataDir: eff.dataDir,
    autostart: (inst.cfg.autostart ?? true) ? 'on' : 'off',
    scope: inst.cfg.scope ?? 'user',
    label: specFor(deps, inst).label,
  };
  if (action === 'get') {
    if (key === undefined) {
      deps.out(`配置文件：${inst.configPath}`);
      for (const [k, v] of Object.entries(current)) deps.out(`  ${k} = ${v}`);
      deps.out(`  env.PATH = ${inst.cfg.env?.PATH ?? ''}`);
      return 0;
    }
    if (!(key in current)) {
      deps.err(`未知配置项：${key}（可选：${Object.keys(current).join('、')}）`);
      return 2;
    }
    deps.out(current[key]!);
    return 0;
  }
  if (action !== 'set' || !key || value === undefined) {
    deps.err('用法：config [get [键]] | config set <键> <值>（键：port、publicUrl、dataDir）');
    return 2;
  }
  if (key === 'autostart') return cmdAutostart(deps, value, prefix);
  if (!(CONFIG_KEYS as readonly string[]).includes(key)) {
    deps.err(`不能修改的配置项：${key}（可修改：${CONFIG_KEYS.join('、')}；开机自启用 autostart on|off）`);
    return 2;
  }
  const cfg: ServerJson = { ...inst.cfg };
  const oldPort = portOf(inst.cfg);
  if (key === 'port') {
    const n = Number(value);
    if (!isValidPort(n)) {
      deps.err(`端口无效：${value}（应为 1–65535 之间的整数）`);
      return 2;
    }
    if (n !== oldPort && !(await deps.probes.portFree(n))) {
      deps.err(`端口 ${n} 已被占用，请换一个`);
      return 1;
    }
    cfg.port = n;
    // 访问地址里用的是旧端口时一并更新
    if (cfg.publicUrl) {
      try {
        const u = new URL(cfg.publicUrl);
        if (u.port === String(oldPort)) {
          u.port = String(n);
          cfg.publicUrl = u.toString().replace(/\/+$/, '');
          deps.out(`访问地址同步改为 ${cfg.publicUrl}`);
        }
      } catch {
        // 地址本身无效时不动它
      }
    }
  } else if (key === 'publicUrl') {
    const u = normalizeUrl(value);
    if (!u) {
      deps.err(`地址无效：${value}（应以 http:// 或 https:// 开头）`);
      return 2;
    }
    cfg.publicUrl = u;
  } else {
    const dir = p.resolve(value);
    const problem = dataDirProblem(deps, dir);
    if (problem) {
      deps.err(problem);
      return 2;
    }
    mkdirSync(dir, { recursive: true });
    cfg.dataDir = dir;
    deps.out(`⚠ 原数据目录 ${eff.dataDir} 未移动；如需保留数据，请先停止服务并把其中内容复制到 ${dir}`);
  }
  return guarded(deps, async () => {
    const backend = backendFor(deps);
    const oldSpec = specFor(deps, inst);
    const wasRunning = backend.status(oldSpec).running || (await deps.alive(oldPort));
    writeServerJson(inst.configPath, cfg);
    deps.out(`✓ 已保存 ${key} = ${key === 'port' ? cfg.port : key === 'publicUrl' ? cfg.publicUrl : cfg.dataDir}`);
    const next = { ...inst, cfg };
    // 重新生成服务定义（端口、数据目录都通过 server.json 生效，定义本身也一并刷新）
    for (const w of backend.register(specFor(deps, next))) deps.out(`⚠ ${w}`);
    if (!wasRunning) {
      deps.out(`服务未在运行；运行 ${commandPath(deps, inst.prefix)} start 启动后生效`);
      return 0;
    }
    try {
      backend.stop(specFor(deps, next));
    } catch {
      // 可能已在 register 时停止
    }
    const code = await startInner(deps, next, false);
    if (code === 0) deps.out('✓ 已重启服务，新配置已生效');
    return code;
  });
}

export async function cmdDoctor(deps: CliDeps, flags: { fix?: boolean; prefix?: string; 'hf-mirror'?: string }): Promise<number> {
  const inst = locate(deps, flags.prefix);
  const cfg = loadServerConfig(deps.env, inst?.cfg ?? {});
  const binDir = inst && existsSync(layout(deps.os, inst.prefix).exe) ? inst.prefix : p.dirname(deps.execPath);
  if (!inst) deps.out('（未找到已安装的服务端，按当前目录与环境变量检查）');
  const input = {
    os: deps.os,
    port: cfg.port,
    dataDir: p.resolve(cfg.dataDir),
    modelDir: p.resolve(cfg.embed.modelDir),
    pathEnv: inst?.cfg.env?.PATH ?? deps.env.PATH ?? '',
    binDir,
    devMode: !!deps.devEntry,
    command: inst ? commandPath(deps, inst.prefix) : undefined,
  };
  let results = await runChecks(input, deps.probes);
  if (flags.fix) {
    const fixable = results.filter((r) => r.level !== 'ok' && r.fixable);
    if (fixable.length === 0) deps.out('没有可以自动修复的项目。');
    if (fixable.some((r) => r.id === 'model')) {
      deps.out('下载向量模型…');
      const r = await deps.download({ modelDir: input.modelDir, endpoints: modelEndpoints({ mirror: flags['hf-mirror'], env: deps.env }), log: deps.out });
      if (r.ok) deps.out(`✓ 向量模型已下载（来源 ${r.endpoint}）${inst ? `；重启服务后启用语义检索：${commandPath(deps, inst.prefix)} restart` : ''}`);
      else deps.out(`⚠ ${r.error}`);
      results = await runChecks(input, deps.probes);
    }
  }
  deps.out(formatChecks(results));
  return results.some((r) => r.level === 'fail') ? 1 : 0;
}

export function cmdLogs(deps: CliDeps, lines: number, prefix?: string): number {
  const inst = need(deps, prefix);
  if (!inst) return 1;
  const file = layout(deps.os, inst.prefix).log;
  if (!existsSync(file)) {
    deps.out(`还没有日志：${file}`);
    return 0;
  }
  const all = readFileSync(file, 'utf8').replace(/\n+$/, '').split('\n');
  deps.out(all.slice(-lines).join('\n'));
  return 0;
}

/** 删除前的安全检查：不删根目录、主目录及过浅的路径。 */
function dangerous(deps: CliDeps, dir: string): boolean {
  const r = p.resolve(dir);
  const parts = r.split(/[\\/]+/).filter(Boolean);
  return r === p.parse(r).root || r === p.resolve(deps.home) || parts.length < 2;
}

export async function cmdUninstall(deps: CliDeps, flags: { purge?: boolean; yes?: boolean; prefix?: string }): Promise<number> {
  const inst = need(deps, flags.prefix, true);
  if (!inst) return 1;
  const L = layout(deps.os, inst.prefix);
  const dataDir = p.resolve(loadServerConfig({}, inst.cfg).dataDir);
  if (flags.purge && dangerous(deps, dataDir)) {
    deps.err(`拒绝删除数据目录 ${dataDir}（路径过于宽泛）；请手动处理`);
    return 1;
  }
  if (flags.purge && !isMatriarchDataDir(dataDir)) {
    deps.err(`拒绝删除数据目录 ${dataDir}：其中没有 matriarch.sqlite 且有其他内容，看起来不是 Matriarch 的数据目录。请手动处理，或不带 --purge 卸载`);
    return 1;
  }
  if (!flags.yes) {
    if (!deps.isTTY) {
      deps.err('非交互环境请加 --yes 确认卸载');
      return 1;
    }
    if (!yes(await deps.prompt(`确定卸载 Matriarch 服务端？将停止并移除系统服务和程序文件${flags.purge ? '' : '（数据保留）'} [y/N]：`))) {
      deps.out('已取消');
      return 1;
    }
    if (flags.purge && (await deps.prompt(`--purge 会永久删除数据目录 ${dataDir}（全部记忆、成员与设置），无法恢复。输入 yes 确认：`)).trim() !== 'yes') {
      deps.out('已取消');
      return 1;
    }
  }
  const backend = backendFor(deps);
  try {
    backend.unregister(specFor(deps, inst));
    deps.out('✓ 已停止并移除系统服务');
  } catch (err) {
    deps.out(`⚠ 移除系统服务时出错：${(err as Error).message}`);
  }
  const manual: string[] = [];
  const remove = (path: string) => {
    if (!existsSync(path)) return;
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      manual.push(path);
    }
  };
  /** 只删除目录里属于 Matriarch 的条目，目录空了再删目录本身；返回保留下来的其他条目。 */
  const list = (dir: string): string[] => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  const removeOwned = (dir: string, owned: RegExp): string[] => {
    if (!existsSync(dir)) return [];
    for (const n of list(dir)) if (owned.test(n) || n === '.DS_Store') remove(p.join(dir, n));
    const left = list(dir).map((n) => p.join(dir, n));
    if (left.length === 0) remove(dir);
    return left.filter((f) => !manual.includes(f));
  };
  remove(L.exe);
  const kept = [
    ...removeOwned(L.onnxruntime, OWNED_FILES.onnxruntime),
    ...removeOwned(L.clients, OWNED_FILES.clients),
    ...removeOwned(L.logs, OWNED_FILES.logs),
  ];
  if (flags.purge) {
    kept.push(...removeOwned(dataDir, OWNED_FILES.data));
    remove(L.config);
    try {
      if (existsSync(inst.prefix) && readdirSync(inst.prefix).length === 0) rmSync(inst.prefix, { recursive: true });
    } catch {
      // 留下空目录不影响
    }
    deps.out('✓ 已删除程序文件、数据目录与配置');
  } else {
    deps.out('✓ 已删除程序文件');
    deps.out(`  已保留：数据目录 ${dataDir}、配置 ${L.config}（重新安装到同一目录会沿用）`);
    deps.out(`  彻底删除：${deps.os === 'win32' ? `Remove-Item -Recurse -Force "${inst.prefix}"` : `rm -rf "${inst.prefix}"`}${dataDir.startsWith(inst.prefix) ? '' : ` "${dataDir}"`}`);
  }
  if (kept.length) deps.out(`  以下文件不是 Matriarch 创建的，已保留：${kept.join('、')}`);
  if (manual.length) deps.out(`⚠ 以下文件正在使用、无法删除，请稍后手动删除：${manual.join('、')}`);
  return 0;
}
