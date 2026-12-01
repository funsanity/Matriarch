import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { VERSION } from '@matriarch/shared/version';
import { Api } from '../api/client';
import type { CliIo } from '../cli';
import { matriarchHome } from '../config/home';
import { getProfile } from '../config/profiles';
import { agentTool } from '../install/tools';
import { confirm, describeError, opts } from './io';
import { addPosixPath, removePosixPath, windowsAddPathCommand, windowsCleanupCommand, windowsRemovePathCommand } from './pathenv';
import { AGENT_PROFILE, binDir, HUMAN_PROFILE, installedBinaryPath, runSetup } from './setup';
import { clearInstalls, isPaused, readInstalls, readPathState, setPaused, writePathState, type PathState } from './state';
import { isCompiledBinary, resolveSys, type Sys } from './sys';

const inside = (child: string, parent: string) => {
  const r = relative(resolve(parent), resolve(child));
  return r === '' || (!!r && !r.startsWith('..') && !isAbsolute(r));
};

// ---- 卸载只删除我们自己写的东西：MATRIARCH_HOME 可能被设成 ~/.local、$HOME 甚至某个仓库 ----

/**
 * 客户端在数据目录里写的全部条目：config.json（config/profiles）、paused / installs.json / path.json（onboard/state）、
 * inbox.json（local/sync）、personal/（personal/store）、cache/（local/cache、local/recall-index、check/*）、
 * queue/（local/queue）、sessions/（hooks/state）、logs/（check/rules）、bin/（本文件，单独按文件处理）。
 */
const HOME_FILES = new Set(['config.json', 'paused', 'installs.json', 'path.json', 'inbox.json']);
const HOME_DIRS = new Set(['personal', 'cache', 'queue', 'sessions', 'logs']);
/** 原子写入的临时文件残留：config.json.<pid>.tmp（profiles）、inbox.json.<pid>.<随机>.tmp（local/fs）。 */
const HOME_TMP = /^(config|inbox|installs|path)\.json\.\d+(\.[a-z0-9]+)?\.tmp$/;
/** bin 里属于我们的：程序本身与升级残留（matriarch.new-<pid>、matriarch.exe.old-<时间>）。 */
const isOurBinEntry = (name: string) => /^matriarch(\.exe)?$/.test(name) || /^matriarch(\.exe)?\.(new|old)-\d+$/.test(name);
const isOurHomeEntry = (name: string) => HOME_FILES.has(name) || HOME_DIRS.has(name) || HOME_TMP.test(name);

function hasProfilesConfig(home: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    return !!raw && typeof raw === 'object' && typeof raw.profiles === 'object' && raw.profiles !== null;
  } catch {
    return false;
  }
}

/** --purge 前的安全检查：返回拒绝原因，可以清理时返回 null。userHomes = 用户主目录（可能有多个来源）。 */
export function purgeRefusal(home: string, userHomes: string[]): string | null {
  const dir = resolve(home);
  if (dirname(dir) === dir) return `${dir} 是文件系统根目录`;
  for (const h of userHomes) if (h && inside(h, dir)) return `${dir} 是你的用户主目录（或其上级目录）`;
  if (!existsSync(dir)) return null;
  const entries = readdirSync(dir);
  if (entries.includes('.git')) return `${dir} 看起来是一个 Git 仓库`;
  if (hasProfilesConfig(dir)) return null;
  if (entries.every((e) => e === 'bin' || isOurHomeEntry(e))) return null;
  return `${dir} 里没有 Matriarch 的 config.json，且有其他文件，不像 Matriarch 数据目录`;
}

/** 删除 dir 中 match 的条目（skip 除外），然后若目录已空则删除目录。 */
function removeOwnEntries(dir: string, match: (name: string) => boolean, skip?: string): { failed: string[]; left: string[]; dirRemoved: boolean } {
  const failed: string[] = [];
  if (!existsSync(dir)) return { failed, left: [], dirRemoved: false };
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (!match(name) || (skip && resolve(p) === resolve(skip))) continue;
    try {
      rmSync(p, { recursive: true, force: true });
    } catch {
      failed.push(p);
    }
  }
  const left = readdirSync(dir);
  if (left.length) return { failed, left, dirRemoved: false };
  try {
    rmdirSync(dir);
    return { failed, left, dirRemoved: true };
  } catch {
    return { failed, left, dirRemoved: false };
  }
}

/** 把正在运行的客户端复制到 <home>/bin；已存在 = 升级。返回给用户看的说明。 */
export function installBinary(sys: Sys): string {
  const target = installedBinaryPath(sys);
  if (!isCompiledBinary(sys.execPath)) return `当前从源码运行（${sys.execPath}），跳过复制可执行文件`;
  if (resolve(sys.execPath) === resolve(target)) return `已在安装位置运行：${target}`;
  const dir = binDir();
  mkdirSync(dir, { recursive: true });
  const upgrade = existsSync(target);
  if (sys.platform === 'win32') {
    // 清理上次升级留下的旧文件（可能仍被占用，失败就留着）
    for (const f of readdirSync(dir)) if (/^matriarch\.exe\.old-\d+$/.test(f)) rmSync(join(dir, f), { force: true });
    if (upgrade) {
      try {
        rmSync(target, { force: true });
      } catch {
        // 正在运行的 exe 不能删除，但可以改名
        renameSync(target, `${target}.old-${Date.now()}`);
      }
    }
    copyFileSync(sys.execPath, target);
  } else {
    // 先写临时文件再改名：覆盖正在运行的旧版本也安全
    const tmp = `${target}.new-${process.pid}`;
    copyFileSync(sys.execPath, tmp);
    chmodSync(tmp, 0o755);
    renameSync(tmp, target);
  }
  return `${upgrade ? '已升级' : '已安装'}客户端 ${VERSION}：${target}`;
}

/** 写 PATH（POSIX：rc 标记块；Windows：用户 PATH）。返回说明行。 */
export function addToPath(sys: Sys): string[] {
  const bin = binDir();
  const prev = readPathState();
  if (sys.platform === 'win32') {
    const r = sys.run(windowsAddPathCommand(bin));
    if (r.code !== 0) return [`⚠ 未能写入用户 PATH（${(r.stderr || r.stdout).trim() || `退出码 ${r.code}`}），请手动把 ${bin} 加入 PATH`];
    writePathState({ ...prev, bin, windowsUserPath: bin });
    return [`已把 ${bin} 加入用户 PATH`];
  }
  const records = addPosixPath(bin, sys.env, sys.platform);
  // 合并历史记录：首次安装时新建的文件仍算新建；换过 shell 的旧文件也保留在记录里
  const merged = new Map<string, boolean>();
  for (const r of prev?.files ?? []) merged.set(r.file, r.created);
  for (const r of records) merged.set(r.file, merged.get(r.file) ?? r.created);
  const state: PathState = { ...prev, bin, files: [...merged].map(([file, created]) => ({ file, created })) };
  writePathState(state);
  return [`已把 ${bin} 加入 PATH：${records.map((r) => r.file).join('、')}`];
}

export async function selfInstallCommand(args: string[], io: CliIo): Promise<number> {
  const o = opts(args, { server: { type: 'string' }, name: { type: 'string' }, yes: { type: 'boolean' }, 'no-path': { type: 'boolean' } });
  if (typeof o.server !== 'string' || !o.server.trim()) {
    io.err('用法：matriarch self-install --server <服务端地址> [--name <账号>] [--yes] [--no-path]');
    return 2;
  }
  const sys = resolveSys(io.sys);
  const target = installedBinaryPath(sys);
  io.out(`安装 Matriarch 客户端 ${VERSION}`);
  try {
    io.out(installBinary(sys));
  } catch (err) {
    io.err(`安装失败：无法写入 ${target}（${describeError(err)}）`);
    return 1;
  }
  if (!o['no-path']) {
    try {
      for (const l of addToPath(sys)) io.out(l);
    } catch (err) {
      io.out(`⚠ 未能写入 PATH（${describeError(err)}），请手动把 ${binDir()} 加入 PATH`);
    }
  }
  const self = existsSync(target) ? target : sys.execPath;
  io.out(`新开一个终端后可直接使用 matriarch；当前终端可用完整路径：${sys.platform === 'win32' ? `& "${self}"` : self}`);
  io.out('');
  // --yes：不再询问（缺账号时直接报错而不是提问）
  const setupIo: CliIo = o.yes ? { ...io, interactive: false, ask: undefined } : io;
  const code = await runSetup({ server: o.server, name: typeof o.name === 'string' ? o.name : undefined }, setupIo);
  if (code !== 0) io.err(`程序已安装，但登录与 Agent 档案尚未完成。处理上面的问题后运行：matriarch setup --server ${o.server.trim().replace(/\/+$/, '')}`);
  return code === 0 ? 0 : 1;
}

export async function pauseCommand(_args: string[], io: CliIo): Promise<number> {
  if (isPaused()) {
    io.out('Matriarch 已处于暂停状态。matriarch resume 恢复。');
    return 0;
  }
  setPaused(true);
  io.out('已暂停 Matriarch：Agent 工具的 hook 不再注入或记录，MCP 检索与 capture_memory 返回“已暂停”。');
  io.out('仓库配置保持不变，随时 matriarch resume 恢复；彻底移除用 matriarch self-uninstall。');
  return 0;
}

export async function resumeCommand(_args: string[], io: CliIo): Promise<number> {
  if (!isPaused()) {
    io.out('Matriarch 正在运行（未暂停）。');
    return 0;
  }
  setPaused(false);
  io.out('已恢复 Matriarch。');
  return 0;
}

export async function selfUninstallCommand(args: string[], io: CliIo): Promise<number> {
  const o = opts(args, { purge: { type: 'boolean' }, yes: { type: 'boolean' } });
  const sys = resolveSys(io.sys);
  const home = matriarchHome();
  const bin = binDir();
  const installs = readInstalls();
  const pathState = readPathState();

  const exe = installedBinaryPath(sys);

  if (o.purge) {
    const refusal = purgeRefusal(home, [homedir(), sys.env.HOME ?? '', sys.env.USERPROFILE ?? '']);
    if (refusal) {
      io.err(`拒绝执行 --purge：${refusal}（数据目录来自 MATRIARCH_HOME 或默认位置）。没有删除任何东西。\n请检查 MATRIARCH_HOME 是否设置正确；只卸载程序可以去掉 --purge 重新运行。`);
      return 1;
    }
  }

  io.out([
    '将移除：',
    `  - ${installs.length} 处仓库接入（逐字节恢复被修改的配置文件）`,
    '  - PATH 设置',
    `  - 程序 ${exe}（${bin} 中的其他文件不受影响）`,
    o.purge ? `  - 数据目录 ${home} 中 Matriarch 的数据（档案、令牌、个人记忆、本地索引；其他文件不受影响）` : `保留：档案与个人记忆（${home}；加 --purge 一并删除）`,
  ].join('\n'));
  if (!o.yes && !(await confirm(io, '确认卸载 Matriarch 客户端？[y/N] '))) {
    io.out('已取消。');
    return 0;
  }
  let purge = !!o.purge;
  if (purge && !o.yes && !(await confirm(io, `将永久删除 ${home}，个人记忆无法恢复。确定吗？[y/N] `))) {
    purge = false;
    io.out('保留数据目录，只卸载程序。');
  }

  const removed: string[] = [];
  const kept: string[] = [];
  const problems: string[] = [];

  // 1. 各仓库接入
  for (const rec of installs) {
    const spec = agentTool(rec.tool);
    if (!existsSync(rec.repoRoot)) {
      io.out(`跳过 ${rec.repoRoot}（${rec.tool}）：仓库已不存在`);
      continue;
    }
    if (!spec) continue;
    try {
      spec.uninstall(rec.repoRoot);
      removed.push(`${rec.repoRoot}：${rec.tool} 接入`);
    } catch (err) {
      problems.push(`${rec.repoRoot}：${rec.tool} 移除失败（${describeError(err)}），可进入该仓库运行 matriarch uninstall ${rec.tool}`);
    }
  }
  if (installs.length) kept.push('各仓库的 .matriarch.json（项目绑定，不含令牌）');
  clearInstalls();

  // 2. PATH
  try {
    if (sys.platform === 'win32') {
      const r = sys.run(windowsRemovePathCommand(pathState?.windowsUserPath ?? bin));
      if (r.code === 0) removed.push(`用户 PATH 中的 ${pathState?.windowsUserPath ?? bin}`);
      else problems.push(`未能修改用户 PATH，请手动删除 ${bin}`);
    } else {
      const files = removePosixPath(pathState?.files, sys.env);
      if (files.length) removed.push(`PATH 设置：${files.join('、')}`);
    }
  } catch (err) {
    problems.push(`PATH 清理失败：${describeError(err)}`);
  }
  writePathState(null);

  // 3. Agent 令牌：--purge 时尽力吊销本机签发的令牌；否则保留（档案还在，仍可使用）
  const agent = getProfile(AGENT_PROFILE);
  const label = agent?.tokenLabel ?? `matriarch@${sys.hostname}`;
  if (agent && purge) {
    const me = getProfile(HUMAN_PROFILE);
    let revoked = false;
    if (agent.tokenId && me) {
      try {
        await new Api(me, { timeoutMs: 4000 }).del(`/members/${encodeURIComponent(agent.memberId)}/tokens/${encodeURIComponent(agent.tokenId)}`);
        revoked = true;
        removed.push(`服务端的 Agent 令牌（标签 ${label}）`);
      } catch {
        // 离线或登录过期：交给管理员
      }
    }
    if (!revoked) problems.push(`未能自动吊销 Agent 令牌：请在管理后台「成员」页吊销标签为 ${label} 的令牌`);
  } else if (agent) kept.push(`Agent 令牌（标签 ${label}）：不再使用时可在管理后台「成员」页吊销`);

  // 4. 程序与数据目录：只删我们写的条目，目录空了才删目录
  const running = resolve(sys.execPath);
  const deferExe = sys.platform === 'win32' && isCompiledBinary(sys.execPath) && running === resolve(exe) && existsSync(exe);
  const hadExe = existsSync(exe);
  const binRes = removeOwnEntries(bin, isOurBinEntry, deferExe ? exe : undefined);
  const failed = [...binRes.failed];
  if (hadExe && !deferExe && !existsSync(exe)) removed.push(binRes.dirRemoved ? `${exe}（及空目录 ${bin}）` : exe);
  if (purge) {
    const homeRes = removeOwnEntries(home, isOurHomeEntry);
    failed.push(...homeRes.failed);
    removed.push(homeRes.dirRemoved ? `数据目录 ${home}` : `${home} 中 Matriarch 的数据（档案、令牌、个人记忆、本地索引）`);
    const foreign = homeRes.left.filter((n) => !(n === 'bin' && deferExe));
    if (foreign.length) kept.push(`${home} 中不属于 Matriarch 的文件未删除：${foreign.join('、')}`);
  }
  if (deferExe) {
    // Windows 运行中的 exe：退出后由分离的 cmd 删除，再删已空的 bin（与 --purge 时的数据目录）
    sys.spawnDetached(windowsCleanupCommand(running, purge ? [bin, home] : [bin]));
    removed.push(`${exe}（本程序退出后几秒内删除）`);
  }
  if (failed.length) problems.push(`未能删除：${failed.join('、')}，请手动删除`);
  if (!purge) kept.push(`档案、令牌与个人记忆：${home}（彻底删除：matriarch self-uninstall --purge，或手动删除该目录）`);

  if (removed.length) io.out(`已移除：\n${removed.map((x) => `  - ${x}`).join('\n')}`);
  if (kept.length) io.out(`已保留：\n${kept.map((x) => `  - ${x}`).join('\n')}`);
  if (problems.length) io.out(`需要手动处理：\n${problems.map((x) => `  - ${x}`).join('\n')}`);
  io.out('卸载完成。新开终端后 matriarch 命令不再可用；重新安装请从管理后台复制一键安装命令。');
  return 0;
}
