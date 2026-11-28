import { CURSOR_EVENTS } from '../hooks/cursor';
import { dropHooks, dropServer, jsonText, ourHookCommand, parseJsonConfig, putServer, readJsonConfig } from './json';
import { BLOCK_BEGIN, BLOCK_END, hookCommand, matriarchCommand, readText, removeBlock, restoreManaged, RULE_TEXT, sameJson, sameText, upsertBlock, writeManaged } from './rules';

/**
 * Cursor 项目级接入：.cursor/mcp.json、.cursor/hooks.json、.cursor/rules/matriarch.mdc。
 *
 * 依据（Cursor 官方文档，按记忆整理；本机未装 cursor-agent）：
 * - `.cursor/mcp.json`：{ mcpServers: { <名>: { command, args } } }，与 Claude 的 .mcp.json 同形。
 * - `.cursor/hooks.json`：{ version: 1, hooks: { <事件>: [{ command }] } }；项目级 hook 从项目根运行。
 *   这里只用 beforeSubmitPrompt / afterFileEdit / stop 三个最早公开的事件；它们都不能注入上下文（见 hooks/cursor.ts），
 *   所以 hook 只做记录，召回级别为 rules。条目里不写 timeout（字段是否支持、单位【不确定】）。
 * - `.cursor/rules/*.mdc`：YAML 头 description / globs / alwaysApply；alwaysApply: true 每次对话都带上。
 */
const MCP = '.cursor/mcp.json';
const HOOKS = '.cursor/hooks.json';
const RULES = '.cursor/rules/matriarch.mdc';
const FRONTMATTER = '---\ndescription: Matriarch 团队记忆：开始任务前检索、用后反馈、踩坑后记录\nalwaysApply: true\n---\n\n';

const isOurs = (entry: any) => ourHookCommand('cursor')(entry?.command);

/** hooks.json 只剩 version（我们补的）时视为空。 */
function hooksSkeleton(o: any): any {
  const c = { ...o };
  if (c.hooks && typeof c.hooks === 'object' && Object.keys(c.hooks).length === 0) delete c.hooks;
  if (c.version === 1) delete c.version;
  return c;
}
const sameHooks = (a: string, b: string) => {
  try {
    return Bun.deepEquals(hooksSkeleton(a.trim() ? JSON.parse(a) : {}), hooksSkeleton(b.trim() ? JSON.parse(b) : {}));
  } catch {
    return false;
  }
};

export function installCursor(repoRoot: string): string[] {
  const mcp = readJsonConfig(repoRoot, MCP);
  const hooks = readJsonConfig(repoRoot, HOOKS);
  const [command, ...prefix] = matriarchCommand();
  putServer(mcp, 'mcpServers', { command, args: [...prefix, 'mcp'] });
  hooks.version ??= 1;
  if (!hooks.hooks || typeof hooks.hooks !== 'object' || Array.isArray(hooks.hooks)) hooks.hooks = {};
  for (const event of CURSOR_EVENTS) {
    hooks.hooks[event] = [...(Array.isArray(hooks.hooks[event]) ? hooks.hooks[event] : []).filter((e: any) => !isOurs(e)), { command: hookCommand('cursor', event) }];
  }
  const mdc = readText(repoRoot, RULES);
  writeManaged(repoRoot, MCP, jsonText(mcp));
  writeManaged(repoRoot, HOOKS, jsonText(hooks));
  // 已有同名文件：只插入标记块；否则整份文件由我们生成（YAML 头 + 标记块）
  writeManaged(repoRoot, RULES, mdc === null || mdc.startsWith(FRONTMATTER) ? FRONTMATTER + upsertBlock(mdc?.slice(FRONTMATTER.length) || null, RULE_TEXT) : upsertBlock(mdc, RULE_TEXT));
  return [MCP, HOOKS, RULES];
}

export function uninstallCursor(repoRoot: string): void {
  restoreManaged(repoRoot, RULES, (cur) => {
    const left = removeBlock(cur, BLOCK_BEGIN, BLOCK_END);
    return left.trim() === FRONTMATTER.trim() || !left.trim() ? null : left;
  }, sameText);
  restoreManaged(repoRoot, HOOKS, (cur) => {
    const o = parseJsonConfig(cur, HOOKS);
    dropHooks(o, isOurs);
    // 返回 ''（而非 null）：原本存在的文件按语义比较后可逐字节还原；原本不存在的文件被删除
    return Object.keys(hooksSkeleton(o)).length ? jsonText(o) : '';
  }, sameHooks);
  restoreManaged(repoRoot, MCP, (cur) => {
    const o = parseJsonConfig(cur, MCP);
    dropServer(o, 'mcpServers');
    return Object.keys(o).length ? jsonText(o) : null;
  }, sameJson);
}
