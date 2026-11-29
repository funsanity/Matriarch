import type { HookInput } from './transcript';

/**
 * Qoder（CLI、IDE、桌面版共用 .qoder/settings.json 的 hooks）：Claude Code 格式，事件与输出相同，直接复用 claude 适配。
 *
 * 依据（docs.qoder.com：cli/hooks、cli/hooks-reference、extensions/hooks）：
 * - 输出必须带 hookSpecificOutput.hookEventName，additionalContext 在 SessionStart / UserPromptSubmit / PreToolUse /
 *   PostToolUse / PostToolUseFailure 生效（IDE 的 PostToolUse 不注入，只记录）。
 * - shell 失败触发 PostToolUseFailure，error 形如 "Command exited with non-zero status code 1"；这里改写成
 *   transcript.toolRunFrom 认识的 "Exit code N\n…" 前缀，保留原文。
 * - IDE 的工具名 run_in_terminal / create_file / search_replace / edit_file 与 Bash / Write / Edit 互为别名。
 */
export { contextOutput, stopOutput, toInternal } from './claude';

const STATUS = /non-zero status code (-?\d+)/;

export function normalize(eventName: string, input: HookInput): HookInput {
  if (eventName !== 'PostToolUseFailure' || typeof input.error !== 'string' || /^Exit code \d+/.test(input.error)) return input;
  const m = STATUS.exec(input.error);
  return { ...input, error: `Exit code ${m ? m[1] : 1}\n${input.error}` };
}
