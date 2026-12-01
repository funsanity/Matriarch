import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { removeBlock, removeDirIfEmpty, TOML_BEGIN, TOML_END, upsertBlock } from '../install/rules';

type Env = Record<string, string | undefined>;

const FISH_FILE = ['.config', 'fish', 'conf.d', 'matriarch.fish'];

const homeOf = (env: Env) => env.HOME || homedir();
const zdot = (env: Env) => env.ZDOTDIR || homeOf(env);

/**
 * macOS 的终端启动登录 bash，只读 .bash_profile、.bash_login、.profile 中第一个存在的。
 * 写进那一个；都不存在时才新建 .bash_profile——否则新建的 .bash_profile 会让 bash 不再读用户已有的 .profile（Homebrew、nvm 的 PATH 丢失）。
 */
function bashLoginFile(home: string): string {
  return ['.bash_profile', '.bash_login', '.profile'].map((f) => join(home, f)).find((f) => existsSync(f)) ?? join(home, '.bash_profile');
}

/** 当前 $SHELL 要写的 rc 文件：zsh → .zshrc；bash → .bashrc（macOS 另加登录文件）；fish → conf.d/matriarch.fish；其他 → .profile。 */
export function posixRcFiles(env: Env, platform: NodeJS.Platform): string[] {
  const home = homeOf(env);
  const shell = basename(env.SHELL ?? '');
  if (shell === 'zsh') return [join(zdot(env), '.zshrc')];
  if (shell === 'bash') return platform === 'darwin' ? [join(home, '.bashrc'), bashLoginFile(home)] : [join(home, '.bashrc')];
  if (shell === 'fish') return [join(home, ...FISH_FILE)];
  return [join(home, '.profile')];
}

/** 卸载时没有安装记录的兜底：所有可能写过的文件。 */
function allRcFiles(env: Env): string[] {
  const home = homeOf(env);
  return [...new Set([join(zdot(env), '.zshrc'), join(home, '.zshrc'), join(home, '.bashrc'), join(home, '.bash_profile'), join(home, '.bash_login'), join(home, '.profile'), join(home, ...FISH_FILE)])];
}

/** 双引号内需要转义的字符：\ " $ `。 */
const dq = (s: string) => `"${s.replace(/[\\"$`]/g, (c) => `\\${c}`)}"`;

const isFish = (file: string) => file.endsWith('matriarch.fish');

function blockFor(file: string, bin: string): string {
  return isFish(file) ? `fish_add_path -g ${dq(bin)}` : `export PATH=${dq(bin).slice(0, -1)}:$PATH"`;
}

/** 把 bin 加入当前 shell 的 rc 文件（标记块，幂等）；返回写过的文件与是否新建。 */
export function addPosixPath(bin: string, env: Env, platform: NodeJS.Platform): { file: string; created: boolean }[] {
  return posixRcFiles(env, platform).map((file) => {
    const created = !existsSync(file);
    const cur = created ? null : readFileSync(file, 'utf8');
    const next = upsertBlock(cur, `# 由 Matriarch 客户端添加（matriarch self-uninstall 会移除）\n${blockFor(file, bin)}`, TOML_BEGIN, TOML_END);
    if (next !== cur) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, next);
    }
    return { file, created };
  });
}

/**
 * 移除标记块；records 来自安装记录（新建的文件移除后若为空则删除），缺省时扫描所有候选文件、只删块。
 * 返回实际改动过的文件。
 */
export function removePosixPath(records?: { file: string; created: boolean }[], env: Env = process.env): string[] {
  const list = records ?? allRcFiles(env).map((file) => ({ file, created: false }));
  const changed: string[] = [];
  for (const { file, created } of list) {
    if (!existsSync(file)) continue;
    const cur = readFileSync(file, 'utf8');
    if (!cur.includes(TOML_BEGIN)) continue;
    const next = removeBlock(cur, TOML_BEGIN, TOML_END);
    if ((created || isFish(file)) && next.trim() === '') {
      rmSync(file, { force: true });
      if (isFish(file)) removeDirIfEmpty(dirname(file));
    } else writeFileSync(file, next);
    changed.push(file);
  }
  return changed;
}

/** PowerShell 单引号字符串。 */
const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * Windows 用户 PATH：读取用的是已展开的值（GetEnvironmentVariable），写回时 %VAR% 引用会变成展开后的路径——
 * 功能等价；不用注册表原文是因为 SetEnvironmentVariable 写入 REG_SZ，原样写回 %VAR% 会失效。
 */
export function windowsAddPathCommand(bin: string): string[] {
  const script = [
    `$b=${psq(bin)}`,
    `$p=[Environment]::GetEnvironmentVariable('Path','User')`,
    `if (-not $p) { $p='' }`,
    `if (($p -split ';') -notcontains $b) { [Environment]::SetEnvironmentVariable('Path', (($p.TrimEnd(';') + ';' + $b).TrimStart(';')), 'User') }`,
  ].join('; ');
  return ['powershell', '-NoProfile', '-Command', script];
}

export function windowsRemovePathCommand(bin: string): string[] {
  const script = [
    `$b=${psq(bin)}`,
    `$p=[Environment]::GetEnvironmentVariable('Path','User')`,
    `if ($p) { [Environment]::SetEnvironmentVariable('Path', (($p -split ';' | Where-Object { $_ -and $_ -ne $b }) -join ';'), 'User') }`,
  ].join('; ');
  return ['powershell', '-NoProfile', '-Command', script];
}

/**
 * Windows 不能删除运行中的 exe：分离一个 cmd，等约 2 秒（本进程退出）后删除这个 exe，
 * 再按顺序用不递归的 rmdir 删除已经空了的目录（目录里还有别的文件时 rmdir 会失败、原样保留）。需以原样参数启动。
 */
export function windowsCleanupCommand(exe: string, emptyDirs: string[]): string[] {
  return ['cmd', '/d', '/s', '/c', `"ping -n 3 127.0.0.1 >nul & del /f /q "${exe}"${emptyDirs.map((d) => ` & rmdir "${d}"`).join('')}"`];
}
