import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

/** 设计 §14.6 入口规则原文。 */
export const RULE_TEXT =
  '开始任务前，先用 `list_favorites` 看收藏，再用 `search_memory` 查相关记忆；只对相关条目调用 `get_memory`；用过的记忆用 `feedback_memory` 反馈；遇到问题并解决、且已验证后，用 `capture_memory` 记录（附试错过程、报错原文与验证结果）。';

export const BLOCK_BEGIN = '<!-- matriarch:begin -->';
export const BLOCK_END = '<!-- matriarch:end -->';
export const TOML_BEGIN = '# matriarch:begin';
export const TOML_END = '# matriarch:end';

/** hook 进程超时（秒）：内部预算 1.2 秒 + 启动。 */
export const HOOK_TIMEOUT_S = 5;

/** 当前 matriarch 可执行命令：编译产物 → 自身；bun 跑源码 → bun + cli.ts；MATRIARCH_BIN 可覆盖。 */
export function matriarchCommand(): string[] {
  if (process.env.MATRIARCH_BIN) return [process.env.MATRIARCH_BIN];
  if (basename(process.execPath).startsWith('bun')) return [process.execPath, resolve(import.meta.dir, '../cli.ts')];
  return [process.execPath];
}

export function shellQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Windows（cmd / Git Bash 都能解析）：参数按 CommandLineToArgvW 规则加双引号；可执行文件补 .exe、用 / 分隔并总是加引号。 */
export function winQuote(s: string, always = false): string {
  if (!always && /^[\w@+=:,./\\-]+$/.test(s)) return s;
  // 引号前的反斜杠加倍再转义引号；结尾的反斜杠加倍（避免吃掉收尾引号）
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/** 把 argv 拼成 hook 配置里的一条命令（platform 可注入以模拟 Windows）。 */
export function hookCommandLine(argv: string[], platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return argv.map(shellQuote).join(' ');
  const [exe = '', ...rest] = argv;
  const bin = (/\.[A-Za-z0-9]+$/.test(exe.split(/[\\/]/).pop() ?? '') ? exe : `${exe}.exe`).replace(/\\/g, '/');
  return [winQuote(bin, true), ...rest.map((a) => winQuote(/^[A-Za-z]:[\\/]/.test(a) ? a.replace(/\\/g, '/') : a))].join(' ');
}

export function hookCommand(tool: string, event: string): string {
  return hookCommandLine([...matriarchCommand(), 'hook', tool, event]);
}

/** 插入或替换标记块；块外内容不动。 */
export function upsertBlock(text: string | null, inner: string, begin = BLOCK_BEGIN, end = BLOCK_END): string {
  const block = `${begin}\n${inner}\n${end}`;
  const i = text?.indexOf(begin) ?? -1;
  const j = i === -1 ? -1 : text!.indexOf(end, i);
  if (text && i !== -1 && j !== -1) return text.slice(0, i) + block + text.slice(j + end.length);
  if (!text) return `${block}\n`;
  return `${text}${text.endsWith('\n') ? '\n' : '\n\n'}${block}\n`;
}

/** 移除标记块及安装时补的空行。 */
export function removeBlock(text: string, begin = BLOCK_BEGIN, end = BLOCK_END): string {
  const i = text.indexOf(begin);
  const j = i === -1 ? -1 : text.indexOf(end, i);
  if (i === -1 || j === -1) return text;
  let head = text.slice(0, i);
  let tail = text.slice(j + end.length);
  if (tail.startsWith('\n')) tail = tail.slice(1);
  if (!tail && head.endsWith('\n\n')) head = head.slice(0, -1);
  return head + tail;
}

// ---- 安装状态：记录被改文件的原文，卸载时若只剩我们的改动则逐字节恢复 ----

const STATE_DIR = '.matriarch';
const STATE_FILE = 'install-state.json';
/** owners：共用的入口规则文件由哪些工具在用（最后一个卸载时才去掉规则块）。 */
type State = Record<string, { existed: boolean; original?: string; owners?: string[] }>;

function statePath(repoRoot: string): string {
  return join(repoRoot, STATE_DIR, STATE_FILE);
}

function loadState(repoRoot: string): State {
  try {
    return JSON.parse(readFileSync(statePath(repoRoot), 'utf8')) as State;
  } catch {
    return {};
  }
}

function saveState(repoRoot: string, s: State): void {
  if (Object.keys(s).length === 0) {
    rmSync(statePath(repoRoot), { force: true });
    removeDirIfEmpty(join(repoRoot, STATE_DIR));
    return;
  }
  mkdirSync(join(repoRoot, STATE_DIR), { recursive: true });
  writeFileSync(statePath(repoRoot), JSON.stringify(s, null, 2));
}

/** 安装写入过的文件（相对仓库根）与状态目录前缀：抓取经验时这些工具配置不算改动。 */
export function managedPaths(repoRoot: string): { files: Set<string>; dirPrefix: string } {
  return { files: new Set(Object.keys(loadState(repoRoot))), dirPrefix: `${STATE_DIR}/` };
}

export function removeDirIfEmpty(dir: string): void {
  try {
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    // 不存在或非空
  }
}

export function readText(repoRoot: string, rel: string): string | null {
  const p = join(repoRoot, rel);
  return existsSync(p) ? readFileSync(p, 'utf8') : null;
}

/** 写入受管理文件；首次写入前记录原文。 */
export function writeManaged(repoRoot: string, rel: string, content: string): void {
  const s = loadState(repoRoot);
  if (!s[rel]) {
    const cur = readText(repoRoot, rel);
    s[rel] = cur === null ? { existed: false } : { existed: true, original: cur };
    saveState(repoRoot, s);
  }
  const p = join(repoRoot, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

/**
 * 卸载受管理文件：strip 去掉我们的改动（返回 null 表示什么都不剩）；
 * 结果与原文等价时写回原文（逐字节），文件原本不存在且已空则删除。
 */
export function restoreManaged(repoRoot: string, rel: string, strip: (cur: string) => string | null, same: (a: string, b: string) => boolean): void {
  const s = loadState(repoRoot);
  const entry = s[rel];
  const cur = readText(repoRoot, rel);
  const p = join(repoRoot, rel);
  if (cur !== null) {
    const stripped = strip(cur);
    if (entry?.existed && stripped !== null && same(stripped, entry.original!)) writeFileSync(p, entry.original!);
    else if (stripped === null || (!entry?.existed && stripped.trim() === '')) {
      if (entry?.existed) writeFileSync(p, '');
      else {
        rmSync(p, { force: true });
        removeDirIfEmpty(dirname(p));
      }
    } else writeFileSync(p, stripped);
  }
  delete s[rel];
  saveState(repoRoot, s);
}

export const sameText = (a: string, b: string) => a.trimEnd() === b.trimEnd();

export function sameJson(a: string, b: string): boolean {
  try {
    return Bun.deepEquals(JSON.parse(a), JSON.parse(b));
  } catch {
    return false;
  }
}

/** 入口规则块（Markdown）。owner 为工具名：AGENTS.md 等文件可能被多个工具共用。 */
export function installRules(repoRoot: string, rel: string, owner: string): void {
  writeManaged(repoRoot, rel, upsertBlock(readText(repoRoot, rel), RULE_TEXT));
  const s = loadState(repoRoot);
  s[rel]!.owners = [...new Set([...(s[rel]!.owners ?? []), owner])];
  saveState(repoRoot, s);
}

/** 规则块由 owner 写入（且尚未卸载）的文件。 */
export function rulesOwnedBy(repoRoot: string, owner: string): string[] {
  return Object.entries(loadState(repoRoot)).filter(([, e]) => e.owners?.includes(owner)).map(([rel]) => rel);
}

/** 还有其他工具在用这个规则文件时只登记移除，规则块保留；最后一个（或未登记使用者的旧安装）才去掉规则块并恢复原文。 */
export function uninstallRules(repoRoot: string, rel: string, owner: string): void {
  const s = loadState(repoRoot);
  const others = (s[rel]?.owners ?? []).filter((o) => o !== owner);
  if (s[rel] && others.length) {
    s[rel]!.owners = others;
    saveState(repoRoot, s);
    return;
  }
  restoreManaged(repoRoot, rel, (cur) => removeBlock(cur), sameText);
}

/**
 * 带 YAML 头的独立规则文件（Cursor .mdc、Qoder / Trae 的 rules/*.md）：文件不存在或由我们生成时整份写（YAML 头 + 标记块）；
 * 用户已有同名文件时只插入标记块。卸载时只剩 YAML 头则删除（或还原原文）。
 */
export function installFrontmatterRule(repoRoot: string, rel: string, frontmatter: string): void {
  const cur = readText(repoRoot, rel);
  writeManaged(repoRoot, rel, cur === null || cur.startsWith(frontmatter) ? frontmatter + upsertBlock(cur?.slice(frontmatter.length) || null, RULE_TEXT) : upsertBlock(cur, RULE_TEXT));
}

export function uninstallFrontmatterRule(repoRoot: string, rel: string, frontmatter: string): void {
  restoreManaged(repoRoot, rel, (cur) => {
    const left = removeBlock(cur, BLOCK_BEGIN, BLOCK_END);
    return left.trim() === frontmatter.trim() || !left.trim() ? null : left;
  }, sameText);
}
