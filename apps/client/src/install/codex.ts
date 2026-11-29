import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  hookCommand, HOOK_TIMEOUT_S, installRules, matriarchCommand, readText, removeBlock, removeDirIfEmpty, restoreManaged, sameText,
  shellQuote, TOML_BEGIN, TOML_END, uninstallRules, upsertBlock, writeManaged,
} from './rules';

/** Codex 事件 → matcher（工具名 T31 实测后调整）。 */
export const CODEX_HOOKS: [event: string, matcher?: string][] = [
  ['SessionStart'],
  ['UserPromptSubmit'],
  ['PreToolUse', 'apply_patch|Edit|Write'],
  ['PostToolUse', 'Bash|apply_patch|Edit|Write'],
  ['Stop'],
  ['SessionEnd'],
];

const CONFIG = '.codex/config.toml';
const FLAGS = '.matriarch/codex-flags.txt';
const RULES = 'AGENTS.md';

const str = (s: string) => JSON.stringify(s); // JSON 字符串即合法的 TOML 基本字符串
const arr = (xs: string[]) => `[${xs.map(str).join(', ')}]`;

function tomlBlock(): string {
  const [command, ...prefix] = matriarchCommand();
  // Matriarch 工具只读写团队记忆：预先批准，否则无交互运行（approval policy never）时调用全部失败
  const lines = ['[mcp_servers.matriarch]', `command = ${str(command!)}`, `args = ${arr([...prefix, 'mcp'])}`, 'default_tools_approval_mode = "approve"'];
  for (const [event, matcher] of CODEX_HOOKS) {
    lines.push('', `[[hooks.${event}]]`);
    if (matcher) lines.push(`matcher = ${str(matcher)}`);
    lines.push(`[[hooks.${event}.hooks]]`, 'type = "command"', `command = ${str(hookCommand('codex', event))}`, `timeout = ${HOOK_TIMEOUT_S}`);
  }
  return lines.join('\n');
}

/** 不受信任的项目里单次运行所需参数（-c 覆盖 + 跳过 hook 信任）。 */
export function codexFlags(): string[] {
  const [command, ...prefix] = matriarchCommand();
  const flags = ['-c', `mcp_servers.matriarch.command=${str(command!)}`, '-c', `mcp_servers.matriarch.args=${arr([...prefix, 'mcp'])}`, '-c', 'mcp_servers.matriarch.default_tools_approval_mode="approve"'];
  for (const [event, matcher] of CODEX_HOOKS) {
    const m = matcher ? `matcher=${str(matcher)},` : '';
    flags.push('-c', `hooks.${event}=[{${m}hooks=[{type="command",command=${str(hookCommand('codex', event))},timeout=${HOOK_TIMEOUT_S}}]}]`);
  }
  flags.push('--dangerously-bypass-hook-trust');
  return flags;
}

export function installCodex(repoRoot: string): string[] {
  writeManaged(repoRoot, CONFIG, upsertBlock(readText(repoRoot, CONFIG), tomlBlock(), TOML_BEGIN, TOML_END));
  mkdirSync(join(repoRoot, '.matriarch'), { recursive: true });
  writeFileSync(
    join(repoRoot, FLAGS),
    `# 项目未被 Codex 信任时，单次运行加上这些参数：codex <参数> …\n${codexFlags().map(shellQuote).join(' ')}\n`,
  );
  installRules(repoRoot, RULES, 'codex');
  return [CONFIG, FLAGS, RULES];
}

export function uninstallCodex(repoRoot: string): void {
  restoreManaged(repoRoot, CONFIG, (cur) => {
    const left = removeBlock(cur, TOML_BEGIN, TOML_END);
    return left.trim() ? left : null;
  }, sameText);
  rmSync(join(repoRoot, FLAGS), { force: true });
  removeDirIfEmpty(join(repoRoot, '.matriarch'));
  uninstallRules(repoRoot, RULES, 'codex');
}
