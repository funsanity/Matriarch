import { dropHooks, dropServer, jsonText, ourHookEntry, parseJsonConfig, putHooks, putServer, readJsonConfig } from './json';
import { installFrontmatterRule, matriarchCommand, restoreManaged, sameJson, uninstallFrontmatterRule, writeManaged } from './rules';

/**
 * WorkBuddy（腾讯，与 CodeBuddy 同源）项目级接入：.workbuddy/mcp.json、.codebuddy/settings.json（hooks）、
 * .codebuddy/rules/matriarch.md。
 *
 * 依据（codebuddy.ai / WorkBuddy 文档：MCP、Rules、Hooks）：
 * - MCP：.workbuddy/mcp.json 的 mcpServers.<名> 为 { command, args }；启动目录不保证是项目根，用 --root 指定。
 * - 规则：.codebuddy/rules/*.md，YAML 头 alwaysApply: true。
 * - Hooks：.codebuddy/settings.json，Claude Code 格式；改文件前的 hook 不能注入上下文，改文件召回放在 PostToolUse。
 * - 项目级配置只在受信任的目录生效。
 */
export const WORKBUDDY_HOOKS: [event: string, matcher?: string][] = [
  ['SessionStart'],
  ['UserPromptSubmit'],
  ['PostToolUse', 'Edit|MultiEdit|Write|NotebookEdit|Bash'],
  ['Stop'],
];

const MCP = '.workbuddy/mcp.json';
const SETTINGS = '.codebuddy/settings.json';
const RULES = '.codebuddy/rules/matriarch.md';
const FRONTMATTER = '---\nalwaysApply: true\ndescription: Matriarch 团队记忆：开始任务前检索、用后反馈、解决问题后记录\n---\n\n';
const isOurs = ourHookEntry('workbuddy');

export function installWorkbuddy(repoRoot: string): string[] {
  const m = readJsonConfig(repoRoot, MCP);
  const [command, ...prefix] = matriarchCommand();
  putServer(m, 'mcpServers', { command, args: [...prefix, 'mcp', '--root', repoRoot] });
  writeManaged(repoRoot, MCP, jsonText(m));
  const s = readJsonConfig(repoRoot, SETTINGS);
  putHooks(s, 'workbuddy', WORKBUDDY_HOOKS);
  writeManaged(repoRoot, SETTINGS, jsonText(s));
  installFrontmatterRule(repoRoot, RULES, FRONTMATTER);
  return [MCP, SETTINGS, RULES];
}

export function uninstallWorkbuddy(repoRoot: string): void {
  uninstallFrontmatterRule(repoRoot, RULES, FRONTMATTER);
  restoreManaged(repoRoot, SETTINGS, (cur) => {
    const o = parseJsonConfig(cur, SETTINGS);
    dropHooks(o, isOurs);
    return Object.keys(o).length ? jsonText(o) : null;
  }, sameJson);
  restoreManaged(repoRoot, MCP, (cur) => {
    const o = parseJsonConfig(cur, MCP);
    dropServer(o, 'mcpServers');
    return Object.keys(o).length ? jsonText(o) : null;
  }, sameJson);
}
