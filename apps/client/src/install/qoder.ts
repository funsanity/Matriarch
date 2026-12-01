import { dropHooks, dropServer, jsonText, ourHookEntry, parseJsonConfig, putHooks, putServer, readJsonConfig } from './json';
import { installFrontmatterRule, matriarchCommand, restoreManaged, sameJson, uninstallFrontmatterRule, writeManaged } from './rules';

/**
 * Qoder 项目级接入（CLI、IDE、桌面版共用）：.qoder/settings.json（mcpServers + hooks）与 .qoder/rules/matriarch.md。
 *
 * 依据（docs.qoder.com：cli/mcp-reference、cli/hooks、cli/memory、user-guide/rules、extensions/hooks）：
 * - .qoder/settings.json 的 mcpServers.<名> 为 { command, args }；项目级 MCP 服务首次使用需在 Qoder 中批准。
 * - hooks 为 Claude Code 格式，timeout 单位为秒；IDE 的工具名 run_in_terminal / create_file / search_replace / edit_file
 *   与 Bash / Write / Edit 互为别名，matcher 两种都写。
 * - 规则：.qoder/rules/*.md，YAML 头 trigger: always_on（CLI 也认 alwaysApply: true）表示始终生效。
 * - 项目级设置只在受信任的目录生效。
 */
export const QODER_HOOKS: [event: string, matcher?: string][] = [
  ['SessionStart'],
  ['UserPromptSubmit'],
  ['PreToolUse', 'Edit|Write|MultiEdit|search_replace|create_file|edit_file'],
  ['PostToolUse', 'Bash|run_in_terminal|Edit|Write|MultiEdit|search_replace|create_file|edit_file'],
  ['PostToolUseFailure', 'Bash|run_in_terminal'],
  ['Stop'],
];

const SETTINGS = '.qoder/settings.json';
const RULES = '.qoder/rules/matriarch.md';
const FRONTMATTER = '---\ntrigger: always_on\nalwaysApply: true\ndescription: Matriarch 团队记忆：开始任务前检索、用后反馈、解决问题后记录\n---\n\n';
const isOurs = ourHookEntry('qoder');

export function installQoder(repoRoot: string): string[] {
  const s = readJsonConfig(repoRoot, SETTINGS);
  const [command, ...prefix] = matriarchCommand();
  putServer(s, 'mcpServers', { command, args: [...prefix, 'mcp'] });
  putHooks(s, 'qoder', QODER_HOOKS);
  writeManaged(repoRoot, SETTINGS, jsonText(s));
  installFrontmatterRule(repoRoot, RULES, FRONTMATTER);
  return [SETTINGS, RULES];
}

export function uninstallQoder(repoRoot: string): void {
  uninstallFrontmatterRule(repoRoot, RULES, FRONTMATTER);
  restoreManaged(repoRoot, SETTINGS, (cur) => {
    const o = parseJsonConfig(cur, SETTINGS);
    dropServer(o, 'mcpServers');
    dropHooks(o, isOurs);
    return Object.keys(o).length ? jsonText(o) : null;
  }, sameJson);
}
