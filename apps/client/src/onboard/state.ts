import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { homePath } from '../config/home';

// 员工端本机状态（都在 matriarchHome() 下）：暂停标记、已接入仓库登记、PATH 改动记录。
// 本文件只依赖 fs，hook 进程可以低成本引用。

/**
 * matriarch pause 的范围（员工端的"停止"）：自动与 Agent 发起的路径全部停下——
 * hook 立即退出 0（不注入、不记录会话、不上报），MCP 的 search_memory / list_favorites / get_memory / capture_memory 返回本说明。
 * 人类在终端显式运行的命令（capture、import、sync…）照常工作；仓库配置与档案不变。
 */
export const PAUSED_TEXT = 'Matriarch 已暂停（matriarch resume 恢复）。本次不提供团队记忆，也不记录经验。';

const pausedFile = () => homePath('paused');

export function isPaused(): boolean {
  try {
    return existsSync(pausedFile());
  } catch {
    return false;
  }
}

export function pausedSince(): string | null {
  try {
    return readFileSync(pausedFile(), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export function setPaused(paused: boolean): void {
  if (!paused) {
    rmSync(pausedFile(), { force: true });
    return;
  }
  mkdirSync(homePath(), { recursive: true, mode: 0o700 });
  writeFileSync(pausedFile(), `${new Date().toISOString()}\n`);
}

/** MCP 工具在暂停时的统一返回；未暂停返回 null。 */
export function pausedResult(): { content: { type: 'text'; text: string }[] } | null {
  return isPaused() ? { content: [{ type: 'text', text: PAUSED_TEXT }] } : null;
}

// ---- 已接入仓库登记：self-uninstall 据此逐个卸载 ----

export interface InstallRecord {
  repoRoot: string;
  tool: string;
  installedAt: string;
}

const installsFile = () => homePath('installs.json');

export function readInstalls(): InstallRecord[] {
  try {
    const raw = JSON.parse(readFileSync(installsFile(), 'utf8'));
    return Array.isArray(raw) ? raw.filter((x) => typeof x?.repoRoot === 'string' && typeof x?.tool === 'string') : [];
  } catch {
    return [];
  }
}

function writeInstalls(list: InstallRecord[]): void {
  if (list.length === 0) {
    rmSync(installsFile(), { force: true });
    return;
  }
  mkdirSync(homePath(), { recursive: true, mode: 0o700 });
  writeFileSync(installsFile(), `${JSON.stringify(list, null, 2)}\n`);
}

export function recordInstall(repoRoot: string, tool: string): void {
  const root = resolve(repoRoot);
  writeInstalls([...readInstalls().filter((x) => !(x.repoRoot === root && x.tool === tool)), { repoRoot: root, tool, installedAt: new Date().toISOString() }]);
}

export function forgetInstall(repoRoot: string, tool: string): void {
  const root = resolve(repoRoot);
  const list = readInstalls();
  const next = list.filter((x) => !(x.repoRoot === root && x.tool === tool));
  if (next.length !== list.length) writeInstalls(next);
}

export function clearInstalls(): void {
  writeInstalls([]);
}

// ---- PATH 改动记录：卸载时只删我们新建的 rc 文件 ----

export interface PathState {
  bin: string;
  /** POSIX：写入过标记块的 rc 文件；created = 文件原本不存在。 */
  files?: { file: string; created: boolean }[];
  /** Windows：加入用户 PATH 的目录。 */
  windowsUserPath?: string;
}

const pathFile = () => homePath('path.json');

export function readPathState(): PathState | null {
  try {
    const raw = JSON.parse(readFileSync(pathFile(), 'utf8'));
    return typeof raw?.bin === 'string' ? raw : null;
  } catch {
    return null;
  }
}

export function writePathState(s: PathState | null): void {
  if (!s) {
    rmSync(pathFile(), { force: true });
    return;
  }
  mkdirSync(homePath(), { recursive: true, mode: 0o700 });
  writeFileSync(pathFile(), `${JSON.stringify(s, null, 2)}\n`);
}
