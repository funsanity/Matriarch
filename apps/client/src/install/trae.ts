import { dropHooks, dropServer, jsonText, ourHookEntry, parseJsonConfig, putHooks, putServer, readJsonConfig } from './json';
import { installFrontmatterRule, matriarchCommand, restoreManaged, sameJson, uninstallFrontmatterRule, writeManaged } from './rules';

/**
 * Trae（含 Trae CN）项目级接入：.trae/mcp.json、.trae/hooks.json、.trae/rules/matriarch.md。
 *
 * 依据（docs.trae.ai / docs.trae.cn：MCP、Rules、Hooks）：
 * - 项目级 MCP：.trae/mcp.json 的 mcpServers.<名> 为 { command, args }，args 支持 ${workspaceFolder}；
 *   需在设置 → MCP 中开启「项目级 MCP」。
 * - 规则：.trae/rules/*.md，YAML 头 alwaysApply: true 表示始终生效。
 * - Hooks：.trae/hooks.json 为 { version: 1, hooks: {...} }，Claude Code 格式（timeout 单位秒）；
 *   事件 SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / Stop，前四个可用 additionalContext 注入；
 *   工具名 Write / Edit / RunCommand。需在设置 → Hooks 中开启。
 */
export const TRAE_HOOKS: [event: string, matcher?: string][] = [
  ['SessionStart'],
  ['UserPromptSubmit'],
  ['PreToolUse', 'Write|Edit'],
  ['PostToolUse', 'RunCommand|Write|Edit'],
  ['Stop'],
];

const MCP = '.trae/mcp.json';
const HOOKS = '.trae/hooks.json';
const RULES = '.trae/rules/matriarch.md';
const FRONTMATTER = '---\nalwaysApply: true\n---\n\n';
const isOurs = ourHookEntry('trae');

export function installTrae(repoRoot: string): string[] {
  const m = readJsonConfig(repoRoot, MCP);
  const [command, ...prefix] = matriarchCommand();
  putServer(m, 'mcpServers', { command, args: [...prefix, 'mcp', '--root', '${workspaceFolder}'] });
  writeManaged(repoRoot, MCP, jsonText(m));
  const h = readJsonConfig(repoRoot, HOOKS);
  if (h.version === undefined) h.version = 1;
  putHooks(h, 'trae', TRAE_HOOKS);
  writeManaged(repoRoot, HOOKS, jsonText(h));
  installFrontmatterRule(repoRoot, RULES, FRONTMATTER);
  return [MCP, HOOKS, RULES];
}

export function uninstallTrae(repoRoot: string): void {
  uninstallFrontmatterRule(repoRoot, RULES, FRONTMATTER);
  restoreManaged(repoRoot, HOOKS, (cur) => {
    const o = parseJsonConfig(cur, HOOKS);
    dropHooks(o, isOurs);
    if (!o.hooks && o.version === 1 && Object.keys(o).length === 1) return null;
    return Object.keys(o).length ? jsonText(o) : null;
  }, sameJson);
  restoreManaged(repoRoot, MCP, (cur) => {
    const o = parseJsonConfig(cur, MCP);
    dropServer(o, 'mcpServers');
    return Object.keys(o).length ? jsonText(o) : null;
  }, sameJson);
}
