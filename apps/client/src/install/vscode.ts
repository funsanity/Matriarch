import { dropServer, jsonText, parseJsonConfig, putServer, readJsonConfig } from './json';
import { installRules, matriarchCommand, restoreManaged, sameJson, uninstallRules, writeManaged } from './rules';

/**
 * VS Code / GitHub Copilot 项目级接入：.vscode/mcp.json 与 .github/copilot-instructions.md。
 *
 * 依据（VS Code 官方 MCP 文档与 Copilot 自定义指令文档，按记忆整理）：
 * - `.vscode/mcp.json` 顶层键是 `servers`（不是 mcpServers），stdio 服务写 { type: "stdio", command, args }；可能另有 `inputs`。
 * - 仓库级指令文件 `.github/copilot-instructions.md` 会自动附加到 Copilot Chat / Agent 请求。
 * - 召回级别 rules：Copilot 的 Agent hooks 尚处预览且格式各版本不一【不确定】，本轮不接 hook。
 * 不确定点：VS Code 允许 mcp.json 带注释（JSONC），这种文件这里拒绝修改并报错，由用户手动添加。
 */
const MCP = '.vscode/mcp.json';
const RULES = '.github/copilot-instructions.md';

export function installVscode(repoRoot: string): string[] {
  const mcp = readJsonConfig(repoRoot, MCP);
  const [command, ...prefix] = matriarchCommand();
  putServer(mcp, 'servers', { type: 'stdio', command, args: [...prefix, 'mcp'] });
  writeManaged(repoRoot, MCP, jsonText(mcp));
  installRules(repoRoot, RULES, 'vscode');
  return [MCP, RULES];
}

export function uninstallVscode(repoRoot: string): void {
  restoreManaged(repoRoot, MCP, (cur) => {
    const o = parseJsonConfig(cur, MCP);
    dropServer(o, 'servers');
    return Object.keys(o).length ? jsonText(o) : null;
  }, sameJson);
  uninstallRules(repoRoot, RULES, 'vscode');
}
