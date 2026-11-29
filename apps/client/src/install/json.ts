import { hookCommand, HOOK_TIMEOUT_S, readText } from './rules';

/** 读取 JSON 配置；不存在或为空视为 {}。带注释（JSONC）或损坏时拒绝修改，避免丢掉用户内容。 */
export function readJsonConfig(repoRoot: string, rel: string): any {
  return parseJsonConfig(readText(repoRoot, rel), rel);
}

export function parseJsonConfig(text: string | null, rel: string): any {
  if (text === null || !text.trim()) return {};
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch {
    // 落到下面
  }
  throw new Error(`${rel} 不是合法 JSON（不支持注释），未修改`);
}

export const jsonText = (o: unknown) => `${JSON.stringify(o, null, 2)}\n`;

/** 写入 o[key].matriarch。 */
export function putServer(o: any, key: string, server: unknown): void {
  o[key] = { ...(o[key] ?? {}), matriarch: server };
}

/** 删除 o[key].matriarch，空对象一并删除。 */
export function dropServer(o: any, key: string): void {
  if (!o[key] || typeof o[key] !== 'object') return;
  delete o[key].matriarch;
  if (Object.keys(o[key]).length === 0) delete o[key];
}

/** 从 o.hooks 的每个事件数组里去掉 isOurs 的条目；空数组、空 hooks 一并删除。 */
export function dropHooks(o: any, isOurs: (entry: any) => boolean): void {
  if (!o.hooks || typeof o.hooks !== 'object') return;
  for (const event of Object.keys(o.hooks)) {
    if (!Array.isArray(o.hooks[event])) continue;
    o.hooks[event] = o.hooks[event].filter((e: any) => !isOurs(e));
    if (o.hooks[event].length === 0) delete o.hooks[event];
  }
  if (Object.keys(o.hooks).length === 0) delete o.hooks;
}

/** 识别我们写入的 hook 命令：`… hook <工具> <事件>`。 */
export const ourHookCommand = (tool: string) => (cmd: unknown) => typeof cmd === 'string' && new RegExp(`\\shook ${tool} [A-Za-z]+$`).test(cmd);

/** 写入 Claude Code 格式的 hooks（o.hooks.<事件> = [{ matcher?, hooks: [{ type, command, timeout }] }]）：先去掉我们旧的条目，保留用户的。 */
export function putHooks(o: any, tool: string, specs: [event: string, matcher?: string][]): void {
  if (!o.hooks || typeof o.hooks !== 'object' || Array.isArray(o.hooks)) o.hooks = {};
  const ours = ourHookEntry(tool);
  for (const [event, matcher] of specs) {
    const entry = { ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: hookCommand(tool, event), timeout: HOOK_TIMEOUT_S }] };
    o.hooks[event] = [...(Array.isArray(o.hooks[event]) ? o.hooks[event] : []).filter((e: any) => !ours(e)), entry];
  }
}

/** hooks 事件数组里由我们写入的条目。 */
export const ourHookEntry = (tool: string) => (entry: any) => Array.isArray(entry?.hooks) && entry.hooks.some((h: any) => ourHookCommand(tool)(h?.command));
