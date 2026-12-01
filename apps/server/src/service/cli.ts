/** matriarch-server 的子命令（serve 之外）：安装、服务管理、环境检查。 */
import { homedir, networkInterfaces, userInfo } from 'node:os';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { VERSION } from '@matriarch/shared/version';
import type { CliDeps } from './common';
import { realProbes } from './doctor';
import { cmdInstall, type InstallFlags } from './install';
import { cmdAutostart, cmdConfig, cmdDoctor, cmdLogs, cmdRestart, cmdStart, cmdStatus, cmdStop, cmdUninstall } from './manage';
import { downloadModel } from './model';
import { isPortFree, matriarchAlive, primaryLanIPv4, waitFor } from './net';
import type { Os, RunResult } from './types';

export const USAGE = `用法：matriarch-server [命令] [选项]

  （不带命令）或 serve [--config <server.json>]
                                   在前台运行服务端（server.json 的值作默认，环境变量可覆盖）
  install [选项]                   一键安装：问答 → 复制程序 → 环境检查 → 下载向量模型 → 注册系统服务并启动
      --prefix <目录>              安装目录（默认：macOS ~/Library/Application Support/Matriarch/server，
                                   Linux ~/.local/share/matriarch，Windows %LOCALAPPDATA%\\Matriarch\\server，
                                   --system 时 /opt/matriarch 或 %ProgramData%\\Matriarch）
      --port <端口>                服务端口（默认 8741，被占用时建议下一个空闲端口）
      --public-url <地址>          成员访问地址（默认 http://<本机局域网 IP>:<端口>）
      --data <目录>                数据目录（默认 <安装目录>/data）
      --autostart | --no-autostart 开机自动启动（默认开启；之后可用 autostart on|off 修改）
      --system                     安装为系统级服务（需 sudo / 管理员；开机即启动，不必登录）
      --yes                        不提问，全部使用默认值（标准输入不是终端时同样不提问）
      --model-dir <目录>           向量模型目录（默认 <数据目录>/models）
      --no-model                   不下载向量模型（检索使用纯关键词）
      --hf-mirror <地址>           只从该地址下载模型（默认先试 huggingface.co，失败改用 hf-mirror.com）
      --label <名称>               系统服务名（默认 macOS io.matriarch.server，其他 matriarch）
  start | stop | restart           启动 / 停止 / 重启服务
  status                           运行状态、PID、端口、访问地址、开机自启、数据目录、版本、日志位置
  autostart [on|off]               查看或修改开机自启
  config [get [键]]                查看配置
  config set <键> <值>             修改配置（键：port、publicUrl、dataDir）；服务在运行时自动重启使其生效
  doctor [--fix] [--hf-mirror <地址>]
                                   环境检查；--fix 自动修复可修复的项目（下载向量模型）
  logs [-n <行数>]                 查看最近的服务日志（默认 50 行）
  uninstall [--purge] [--yes]      停止并移除系统服务与程序文件；数据目录与 server.json 默认保留，
                                   --purge 一并删除（需再次确认）
  version                          显示版本
  help                             显示本帮助

管理命令都可加 --prefix <安装目录>；默认使用本程序所在目录的 server.json。
环境变量：MATRIARCH_SERVICE_DIR 指定服务定义文件（plist / systemd 单元）写到哪个目录。`;

type Spec = Record<string, { type: 'string' | 'boolean'; short?: string }>;

class UsageError extends Error {}

function parse(args: string[], spec: Spec) {
  try {
    const r = parseArgs({ args, options: spec, allowPositionals: true, strict: true });
    return { flags: r.values as Record<string, string | boolean | undefined>, positionals: r.positionals };
  } catch (err) {
    const msg = (err as Error).message;
    const m = /Unknown option '([^']+)'/.exec(msg);
    throw new UsageError(m ? `不认识的参数：${m[1]}` : `参数错误：${msg}`);
  }
}

const PREFIX: Spec = { prefix: { type: 'string' } };

const INSTALL: Spec = {
  ...PREFIX,
  port: { type: 'string' },
  'public-url': { type: 'string' },
  data: { type: 'string' },
  autostart: { type: 'boolean' },
  'no-autostart': { type: 'boolean' },
  system: { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
  'model-dir': { type: 'string' },
  'no-model': { type: 'boolean' },
  'hf-mirror': { type: 'string' },
  label: { type: 'string' },
};

export async function runServiceCli(argv: string[], deps: CliDeps): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case 'help':
      case '--help':
      case '-h':
        deps.out(USAGE);
        return 0;
      case 'version':
      case '--version':
      case '-v':
        deps.out(VERSION);
        return 0;
      case 'install': {
        const { flags } = parse(rest, INSTALL);
        if (flags.autostart && flags['no-autostart']) throw new UsageError('--autostart 与 --no-autostart 不能同时使用');
        return await cmdInstall(flags as InstallFlags, deps);
      }
      case 'uninstall': {
        const { flags } = parse(rest, { ...PREFIX, purge: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' } });
        return await cmdUninstall(deps, flags as { purge?: boolean; yes?: boolean; prefix?: string });
      }
      case 'start':
      case 'stop':
      case 'restart':
      case 'status': {
        const { flags, positionals } = parse(rest, PREFIX);
        if (positionals.length) throw new UsageError(`${cmd} 不需要参数：${positionals.join(' ')}`);
        const prefix = flags.prefix as string | undefined;
        if (cmd === 'start') return await cmdStart(deps, prefix);
        if (cmd === 'stop') return await cmdStop(deps, prefix);
        if (cmd === 'restart') return await cmdRestart(deps, prefix);
        return await cmdStatus(deps, prefix);
      }
      case 'autostart': {
        const { flags, positionals } = parse(rest, PREFIX);
        return await cmdAutostart(deps, positionals[0], flags.prefix as string | undefined);
      }
      case 'config': {
        const { flags, positionals } = parse(rest, PREFIX);
        return await cmdConfig(deps, positionals, flags.prefix as string | undefined);
      }
      case 'doctor': {
        const { flags } = parse(rest, { ...PREFIX, fix: { type: 'boolean' }, 'hf-mirror': { type: 'string' } });
        return await cmdDoctor(deps, flags as { fix?: boolean; prefix?: string; 'hf-mirror'?: string });
      }
      case 'logs': {
        const { flags } = parse(rest, { ...PREFIX, n: { type: 'string', short: 'n' } });
        const n = flags.n === undefined ? 50 : Number(flags.n);
        if (!Number.isInteger(n) || n <= 0) throw new UsageError(`行数无效：${flags.n}`);
        return cmdLogs(deps, n, flags.prefix as string | undefined);
      }
      default:
        deps.err(`未知命令：${cmd}`);
        deps.err(USAGE);
        return 2;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      deps.err(err.message);
      deps.err('运行 matriarch-server help 查看用法');
      return 2;
    }
    deps.err(`出错：${(err as Error).message}`);
    return 1;
  }
}

function currentOs(): Os {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
}

function realRun(cmd: string[]): RunResult {
  try {
    const p = Bun.spawnSync(cmd, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    return { code: p.exitCode ?? 1, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
  } catch (err) {
    return { code: 127, stdout: '', stderr: `无法执行 ${cmd[0]}：${(err as Error).message}` };
  }
}

const SAFE_USER = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

export function realDeps(): CliDeps {
  const os = currentOs();
  const uid = process.getuid?.() ?? -1;
  const devMode = /^bun(\.exe)?$/i.test(basename(process.execPath));
  let user = process.env.USER ?? process.env.USERNAME ?? '';
  if (!user) {
    try {
      user = userInfo().username;
    } catch {
      user = 'unknown';
    }
  }
  return {
    os,
    env: process.env,
    home: homedir(),
    uid,
    isRoot: uid === 0,
    user,
    execPath: process.execPath,
    devEntry: devMode ? Bun.main : null,
    isTTY: !!process.stdin.isTTY,
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    prompt: async (q) => (globalThis.prompt(q) ?? '').trim(),
    run: realRun,
    probes: realProbes(matriarchAlive, isPortFree),
    lanIp: () => primaryLanIPv4(networkInterfaces()),
    download: downloadModel,
    // 只认 Matriarch 自己（未登录访问 /api/v1/me 返回 401），端口上别的程序不算
    waitHealthy: (port, ms) => waitFor(() => matriarchAlive(port), ms),
    alive: (port) => matriarchAlive(port),
    resolveUserHome(name) {
      if (!SAFE_USER.test(name)) return null;
      if (os === 'darwin') {
        const r = realRun(['dscl', '.', '-read', `/Users/${name}`, 'NFSHomeDirectory']);
        return /NFSHomeDirectory:\s*(\S.*)$/m.exec(r.stdout)?.[1]?.trim() ?? null;
      }
      if (os === 'linux') {
        const r = realRun(['getent', 'passwd', name]);
        return r.code === 0 ? (r.stdout.trim().split(':')[5] ?? null) : null;
      }
      return null;
    },
  };
}
