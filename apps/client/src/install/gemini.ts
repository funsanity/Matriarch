import { dropHooks, dropServer, jsonText, ourHookCommand, parseJsonConfig, putServer, readJsonConfig } from './json';
import { hookCommand, HOOK_TIMEOUT_S, installRules, matriarchCommand, restoreManaged, sameJson, uninstallRules, writeManaged } from './rules';

/**
 * Gemini CLI 项目级接入：.gemini/settings.json（mcpServers + hooks）与 GEMINI.md 入口规则块。
 *
 * 依据（Gemini CLI 官方文档，按记忆整理；本机未装 gemini）：
 * - 项目级设置文件 `<项目>/.gemini/settings.json`；`mcpServers.<名>` 为 { command, args, trust? }，trust: true 跳过逐次确认
 *   （与 Codex 的 default_tools_approval_mode = "approve" 同理：无交互运行时否则调用会被拒）。
 * - hooks：`hooks.<事件>: [{ matcher?, hooks: [{ type: "command", command, timeout }] }]`，timeout 单位是【毫秒】；
 *   工具事件的 matcher 是工具名正则。
 * - 上下文文件默认是项目根的 GEMINI.md。
 * 不确定点：部分早期版本需要在设置里显式开启 hooks（字段名在各版本间变过），这里不写开关以免写出无效字段；
 * 项目未被 Gemini 信任（Trusted Folders）时项目级设置不生效，退化为只有 GEMINI.md。
 */
export const GEMINI_HOOKS: [event: string, matcher?: string][] = [
  ['SessionStart'],
  ['BeforeAgent'],
  ['AfterTool', 'write_file|replace|run_shell_command'],
  ['SessionEnd'],
];

const SETTINGS = '.gemini/settings.json';
const RULES = 'GEMINI.md';
const isOurs = (entry: any) => Array.isArray(entry?.hooks) && entry.hooks.some((h: any) => ourHookCommand('gemini')(h?.command));

export function installGemini(repoRoot: string): string[] {
  const s = readJsonConfig(repoRoot, SETTINGS);
  const [command, ...prefix] = matriarchCommand();
  putServer(s, 'mcpServers', { command, args: [...prefix, 'mcp'], trust: true });
  if (!s.hooks || typeof s.hooks !== 'object' || Array.isArray(s.hooks)) s.hooks = {};
  for (const [event, matcher] of GEMINI_HOOKS) {
    const entry = { ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: hookCommand('gemini', event), timeout: HOOK_TIMEOUT_S * 1000 }] };
    s.hooks[event] = [...(Array.isArray(s.hooks[event]) ? s.hooks[event] : []).filter((e: any) => !isOurs(e)), entry];
  }
  writeManaged(repoRoot, SETTINGS, jsonText(s));
  installRules(repoRoot, RULES, 'gemini');
  return [SETTINGS, RULES];
}

export function uninstallGemini(repoRoot: string): void {
  restoreManaged(repoRoot, SETTINGS, (cur) => {
    const o = parseJsonConfig(cur, SETTINGS);
    dropServer(o, 'mcpServers');
    dropHooks(o, isOurs);
    return Object.keys(o).length ? jsonText(o) : null;
  }, sameJson);
  uninstallRules(repoRoot, RULES, 'gemini');
}
