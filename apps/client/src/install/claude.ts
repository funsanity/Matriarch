import { hookCommand, HOOK_TIMEOUT_S, installRules, matriarchCommand, readText, restoreManaged, sameJson, uninstallRules, writeManaged } from './rules';

/** Claude Code 事件 → matcher（undefined 表示不限工具）。 */
export const CLAUDE_HOOKS: [event: string, matcher?: string][] = [
  ['SessionStart'],
  ['UserPromptSubmit'],
  ['PreToolUse', 'Edit|Write|MultiEdit|NotebookEdit'],
  ['PostToolUse', 'Bash|Edit|Write|MultiEdit|NotebookEdit'],
  ['PostToolUseFailure', 'Bash'],
  ['Stop'],
  ['SessionEnd'],
];

const MCP = '.mcp.json';
const SETTINGS = '.claude/settings.json';
const RULES = 'CLAUDE.md';

const isOurs = (entry: any) =>
  Array.isArray(entry?.hooks) && entry.hooks.some((h: any) => typeof h?.command === 'string' && /\shook claude [A-Za-z]+$/.test(h.command));

function parseJson(text: string | null, rel: string): any {
  if (text === null || !text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${rel} 不是合法 JSON，未修改`);
  }
}

export function installClaude(repoRoot: string): string[] {
  const mcp = parseJson(readText(repoRoot, MCP), MCP);
  const settings = parseJson(readText(repoRoot, SETTINGS), SETTINGS);
  const [command, ...prefix] = matriarchCommand();
  mcp.mcpServers = { ...(mcp.mcpServers ?? {}), matriarch: { command, args: [...prefix, 'mcp'] } };
  settings.hooks ??= {};
  for (const [event, matcher] of CLAUDE_HOOKS) {
    const entry = { ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: hookCommand('claude', event), timeout: HOOK_TIMEOUT_S }] };
    settings.hooks[event] = [...(settings.hooks[event] ?? []).filter((e: any) => !isOurs(e)), entry];
  }
  writeManaged(repoRoot, MCP, `${JSON.stringify(mcp, null, 2)}\n`);
  writeManaged(repoRoot, SETTINGS, `${JSON.stringify(settings, null, 2)}\n`);
  installRules(repoRoot, RULES, 'claude');
  return [MCP, SETTINGS, RULES];
}

export function uninstallClaude(repoRoot: string): void {
  restoreManaged(repoRoot, MCP, (cur) => {
    const o = parseJson(cur, MCP);
    if (o.mcpServers) {
      delete o.mcpServers.matriarch;
      if (Object.keys(o.mcpServers).length === 0) delete o.mcpServers;
    }
    return Object.keys(o).length ? `${JSON.stringify(o, null, 2)}\n` : null;
  }, sameJson);
  restoreManaged(repoRoot, SETTINGS, (cur) => {
    const o = parseJson(cur, SETTINGS);
    for (const event of Object.keys(o.hooks ?? {})) {
      o.hooks[event] = (o.hooks[event] ?? []).filter((e: any) => !isOurs(e));
      if (o.hooks[event].length === 0) delete o.hooks[event];
    }
    if (o.hooks && Object.keys(o.hooks).length === 0) delete o.hooks;
    return Object.keys(o).length ? `${JSON.stringify(o, null, 2)}\n` : null;
  }, sameJson);
  uninstallRules(repoRoot, RULES, 'claude');
}
