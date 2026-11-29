/** 服务管理命令共用：可注入的依赖、定位安装目录、由 server.json 生成服务定义。 */
import { existsSync } from 'node:fs';
import { DEFAULT_PORT, readServerJson, type ServerJson } from '../config';
import type { DoctorProbes } from './doctor';
import { launchdBackend } from './launchd';
import type { DownloadOptions, DownloadResult } from './model';
import * as p from 'node:path';
import { defaultLabel, defaultPrefix, isMatriarchDataDir, layout } from './paths';
import { systemdBackend } from './systemd';
import type { Os, Runner, Scope, ServiceBackend, ServiceSpec } from './types';
import { windowsBackend } from './windows';

export interface CliDeps {
  os: Os;
  env: Record<string, string | undefined>;
  home: string;
  /** Windows 上为 -1。 */
  uid: number;
  isRoot: boolean;
  /** 当前用户名。 */
  user: string;
  /** 正在运行的可执行文件（安装包里的 matriarch-server；开发模式下是 bun）。 */
  execPath: string;
  /** 开发模式（bun 运行源码）时的入口文件；单文件可执行程序为 null。 */
  devEntry: string | null;
  isTTY: boolean;
  out(line: string): void;
  err(line: string): void;
  prompt(question: string): Promise<string>;
  run: Runner;
  /** 测试注入；默认按平台选择 launchd / systemd / 计划任务。 */
  backend?: ServiceBackend;
  probes: DoctorProbes;
  lanIp(): string | null;
  download(opts: DownloadOptions): Promise<DownloadResult>;
  waitHealthy(port: number, timeoutMs: number): Promise<boolean>;
  alive(port: number): Promise<boolean>;
  /** 系统级安装时查运行用户的主目录。 */
  resolveUserHome(user: string): string | null;
}

export function backendFor(deps: CliDeps): ServiceBackend {
  if (deps.backend) return deps.backend;
  if (deps.os === 'darwin') return launchdBackend({ run: deps.run, home: deps.home, uid: deps.uid });
  if (deps.os === 'win32') return windowsBackend({ run: deps.run });
  return systemdBackend({ run: deps.run, home: deps.home, env: deps.env, user: deps.user });
}

export interface Installation {
  prefix: string;
  configPath: string;
  cfg: ServerJson;
}

/** 安装目录：--prefix；否则本程序所在目录；再否则平台默认的用户级、系统级目录。 */
export function locate(deps: CliDeps, prefixArg?: string): Installation | null {
  const cands = prefixArg
    ? [p.resolve(prefixArg)]
    : [p.dirname(deps.execPath), defaultPrefix(deps.os, 'user', deps.env, deps.home), defaultPrefix(deps.os, 'system', deps.env, deps.home)];
  for (const prefix of cands) {
    const configPath = layout(deps.os, prefix).config;
    if (existsSync(configPath)) return { prefix, configPath, cfg: readServerJson(configPath) };
  }
  return null;
}

export const NOT_INSTALLED = '未找到已安装的 Matriarch 服务端（server.json）。请用 --prefix <安装目录> 指定，或先运行 install。';

/** 服务进程的命令行：安装目录里的可执行文件；开发模式下用 bun 运行源码入口。 */
export function programFor(deps: CliDeps, prefix: string): string[] {
  const L = layout(deps.os, prefix);
  const tail = ['serve', '--config', L.config, ...(deps.os === 'win32' ? ['--log', L.log] : [])];
  if (!existsSync(L.exe) && deps.devEntry) return [deps.execPath, deps.devEntry, ...tail];
  return [L.exe, ...tail];
}

export function specFor(deps: CliDeps, inst: Installation): ServiceSpec {
  const L = layout(deps.os, inst.prefix);
  const scope: Scope = inst.cfg.scope ?? 'user';
  return {
    os: deps.os,
    scope,
    label: inst.cfg.label ?? defaultLabel(deps.os),
    program: programFor(deps, inst.prefix),
    workingDir: inst.prefix,
    logPath: L.log,
    pidFile: L.pid,
    env: inst.cfg.env ?? {},
    autostart: inst.cfg.autostart ?? true,
    runAsUser: scope === 'system' ? (inst.cfg.user ?? (deps.env.SUDO_USER || deps.user)) : undefined,
    serviceDir: deps.env.MATRIARCH_SERVICE_DIR || undefined,
  };
}

/**
 * 数据目录必须是新的、空的或 Matriarch 自己的：系统级安装会 chown -R 交给运行用户，uninstall --purge 会删除其中的数据。
 * 不合格时返回给用户的中文说明。
 */
export function dataDirProblem(deps: CliDeps, dir: string): string | null {
  const d = p.resolve(dir);
  if (d !== p.parse(d).root && d !== p.resolve(deps.home) && isMatriarchDataDir(d)) return null;
  return (
    `数据目录 ${d} 里已有其他内容，不能用作 Matriarch 的数据目录（系统级安装会把它整个交给服务的运行用户，` +
    'uninstall --purge 会删除其中的数据）。请指定一个新的或空的目录'
  );
}

export function portOf(cfg: ServerJson): number {
  return cfg.port ?? DEFAULT_PORT;
}

/** 给用户复制的命令路径（含空格时加引号；PowerShell 里调用带引号的路径要加 &）。 */
export function commandPath(deps: CliDeps, prefix: string): string {
  const prog = programFor(deps, prefix);
  const head = prog[0] === layout(deps.os, prefix).exe ? [prog[0]!] : prog.slice(0, 2);
  const q = (s: string) => (/[\s"'$&()]/.test(s) ? `"${s}"` : s);
  const cmd = head.map(q).join(' ');
  return deps.os === 'win32' && cmd.startsWith('"') ? `& ${cmd}` : cmd;
}

export function yes(answer: string): boolean {
  return /^(y|yes|是|好|确定)$/i.test(answer.trim());
}

export function no(answer: string): boolean {
  return /^(n|no|否|不)$/i.test(answer.trim());
}
