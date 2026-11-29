import { afterEditAdapter } from './after-edit';
import type { HookInput } from './transcript';

/**
 * DeepSeek Harness hook 适配：经官方插件 @deepseek-ai/dsh-hooks-claude-code 运行 Claude Code 格式的 .dsh/hooks.json。
 *
 * 依据（deepseek-ai/deepseek-harness 源码：packages/experimental/hooks-claude-code、hook-protocol、tool-fs、tool-bash）：
 * - stdin：session_id、transcript_path（恒为空）、hook_event_name、cwd；UserPromptSubmit 带 prompt；
 *   PreToolUse / PostToolUse 带 tool_name、tool_input（原始参数），PostToolUse 另带 tool_response（纯文本）。
 * - 输出 hookSpecificOutput.additionalContext 在 SessionStart / UserPromptSubmit / PostToolUse 生效（hookEventName 必须与事件一致）；
 *   PreToolUse 的上下文被忽略，所以改文件的召回放在 PostToolUse（改后召回）。Stop 支持 { decision: 'block', reason }。
 * - 工具名区分大小写：write（file_path, content）、edit（file_path, old_string, new_string）、apply_patch（input 补丁文本）、
 *   bash / pwsh（command）。bash 的结果是输出文本，非零退出时末尾追加 "[exit code: N]"。
 */
const EXIT_SUFFIX = /\n?\[exit code: (-?\d+)\]\s*$/;

/** bash 的纯文本结果 → { output, exit_code }（transcript.toolRunFrom 认识的形状）。 */
function normalizeShell(eventName: string, input: HookInput): HookInput {
  if (eventName !== 'PostToolUse' || !['bash', 'pwsh'].includes(String(input.tool_name ?? ''))) return input;
  const r = input.tool_response;
  if (typeof r !== 'string') return input;
  const m = EXIT_SUFFIX.exec(r);
  return { ...input, tool_response: { output: m ? r.slice(0, m.index) : r, exit_code: m ? Number(m[1]) : 0 } };
}

export const { canInject, normalize, toInternal, contextOutput, stopOutput } = afterEditAdapter({
  edit: ['write', 'edit', 'apply_patch'],
  shell: ['bash', 'pwsh'],
  normalize: normalizeShell,
});
