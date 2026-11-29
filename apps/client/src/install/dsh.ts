import { join } from 'node:path';
import { dropHooks, jsonText, ourHookEntry, parseJsonConfig, putHooks, readJsonConfig } from './json';
import { installRules, matriarchCommand, restoreManaged, sameJson, uninstallRules, writeManaged } from './rules';

/**
 * DeepSeek Harness 项目级接入：.dsh/matriarch.patch.yml（启动时用 --patch 加载）、.dsh/hooks.json、AGENTS.md 规则块。
 *
 * 依据（deepseek-ai/deepseek-harness 源码与文档：apps/cli/src/profile-boot.ts、docs/cli-help.md、docs/config-catalog.md、
 * packages/mcp/mcp-client、packages/experimental/hooks-claude-code、packages/context/agent-instructions）：
 * - dsh 不自动读取项目目录里的配置；额外配置以 Cordis patch（YAML）经 `--patch <文件>` 加载，新行写在 `- insert:` 下。
 * - MCP：@deepseek-ai/dsh-mcp-client，stdio 字段 transport / serverName / command / args / cwd。
 * - hook：@deepseek-ai/dsh-hooks-claude-code 运行 Claude Code 格式的 hooks 文件（configPath / projectDir），
 *   需先用 `dsh plugin add` 安装到所用 profile。工具名区分大小写：write / edit / apply_patch / bash / pwsh。
 * - 指令：默认加载项目里的 AGENTS.md / CLAUDE.md。
 * patch 与 hooks 文件里是本机绝对路径（与其他工具的配置一样）。
 */
export const DSH_HOOKS: [event: string, matcher?: string][] = [
  ['SessionStart'],
  ['UserPromptSubmit'],
  ['PostToolUse', 'write|edit|apply_patch|bash|pwsh'],
  ['Stop'],
];

export const DSH_PATCH = '.dsh/matriarch.patch.yml';
const HOOKS = '.dsh/hooks.json';
const RULES = 'AGENTS.md';
const isOurs = ourHookEntry('dsh');
const q = (v: unknown) => JSON.stringify(v);

export function dshPatch(repoRoot: string): string {
  const [command, ...prefix] = matriarchCommand();
  return [
    '- insert:',
    '    - id: matriarch-mcp',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        transport: stdio',
    '        serverName: matriarch',
    `        command: ${q(command)}`,
    `        args: ${q([...prefix, 'mcp'])}`,
    `        cwd: ${q(repoRoot)}`,
    '    - id: matriarch-hooks',
    "      name: '@deepseek-ai/dsh-hooks-claude-code'",
    '      config:',
    `        configPath: ${q(join(repoRoot, HOOKS))}`,
    `        projectDir: ${q(repoRoot)}`,
    '',
  ].join('\n');
}

export function installDsh(repoRoot: string): string[] {
  const h = readJsonConfig(repoRoot, HOOKS);
  putHooks(h, 'dsh', DSH_HOOKS);
  writeManaged(repoRoot, HOOKS, jsonText(h));
  writeManaged(repoRoot, DSH_PATCH, dshPatch(repoRoot));
  installRules(repoRoot, RULES, 'dsh');
  return [DSH_PATCH, HOOKS, RULES];
}

export function uninstallDsh(repoRoot: string): void {
  restoreManaged(repoRoot, DSH_PATCH, () => null, (a, b) => a === b);
  restoreManaged(repoRoot, HOOKS, (cur) => {
    const o = parseJsonConfig(cur, HOOKS);
    dropHooks(o, isOurs);
    return Object.keys(o).length ? jsonText(o) : null;
  }, sameJson);
  uninstallRules(repoRoot, RULES, 'dsh');
}
