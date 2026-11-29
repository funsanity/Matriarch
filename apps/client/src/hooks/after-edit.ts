import type { InternalEvent } from './recall';
import type { HookInput } from './transcript';
import { editedPaths, toolRunFrom } from './transcript';

/**
 * "改后召回"型 hook 适配：工具在改文件之前的 hook 不能注入上下文（只能放行 / 拦截），
 * 所以在编辑工具完成后（PostToolUse）按刚改的文件召回，命令工具完成后按输出召回。
 * 事件名沿用 Claude Code 格式：SessionStart / UserPromptSubmit / PostToolUse / PostToolUseFailure / Stop / SessionEnd。
 */
export interface AfterEditSpec {
  /** 编辑类工具名（区分大小写）。 */
  edit: string[];
  /** 命令类工具名。 */
  shell: string[];
  /** 能注入上下文的事件。 */
  inject?: string[];
  /** 把工具特有的结果规范成 transcript.toolRunFrom 认识的形状。 */
  normalize?(eventName: string, input: HookInput): HookInput;
}

export function afterEditAdapter(spec: AfterEditSpec) {
  const injectable = new Set(spec.inject ?? ['SessionStart', 'UserPromptSubmit', 'PostToolUse']);
  const canInject = (eventName: string) => injectable.has(eventName);
  return {
    canInject,
    normalize: (eventName: string, input: HookInput) => (spec.normalize ? spec.normalize(eventName, input) : input),
    toInternal(eventName: string, input: HookInput, cwd: string): InternalEvent | null {
      switch (eventName) {
        case 'SessionStart':
          return { kind: 'session-start' };
        case 'UserPromptSubmit':
          return typeof input.prompt === 'string' && input.prompt.trim() ? { kind: 'prompt', text: input.prompt.slice(0, 20_000) } : null;
        case 'PostToolUse':
        case 'PostToolUseFailure': {
          const tool = String(input.tool_name ?? '');
          if (eventName === 'PostToolUse' && spec.edit.includes(tool)) {
            const paths = editedPaths(input, cwd);
            return paths.length ? { kind: 'pre-edit', paths } : null;
          }
          if (spec.shell.includes(tool)) {
            const run = toolRunFrom(input);
            return run ? { kind: 'post-tool', output: run.output } : null;
          }
          return null;
        }
        case 'Stop':
        case 'SessionEnd':
          return { kind: 'session-end' };
        default:
          return null;
      }
    },
    contextOutput(eventName: string, text: string): string {
      return text && canInject(eventName) ? JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext: text } }) : '';
    },
    stopOutput(eventName: string, reason: string): string {
      return eventName === 'Stop' && reason ? JSON.stringify({ decision: 'block', reason }) : '';
    },
  };
}
