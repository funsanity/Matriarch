import type { InternalEvent } from './recall';
import type { HookInput } from './transcript';
import { editedPaths, toolRunFrom } from './transcript';

/** Claude Code 与 Codex 的 hook 事件名相同（T1 记录），这里统一映射为内部事件。 */
export function toInternal(eventName: string, input: HookInput, cwd: string): InternalEvent | null {
  switch (eventName) {
    case 'SessionStart':
      return { kind: 'session-start' };
    case 'UserPromptSubmit':
      return typeof input.prompt === 'string' && input.prompt.trim() ? { kind: 'prompt', text: input.prompt.slice(0, 20_000) } : null;
    case 'PreToolUse': {
      const paths = editedPaths(input, cwd);
      return paths.length ? { kind: 'pre-edit', paths } : null;
    }
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      const run = toolRunFrom(input);
      // 三期：编辑类工具（Edit / Write / apply_patch）完成后对刚改的文件跑检查规则
      const paths = eventName === 'PostToolUse' ? editedPaths(input, cwd) : [];
      if (!run && paths.length === 0) return null;
      return { kind: 'post-tool', output: run?.output ?? '', ...(paths.length ? { paths } : {}) };
    }
    case 'Stop':
    case 'SessionEnd':
      return { kind: 'session-end' };
    default:
      return null;
  }
}

/** 注入上下文（SessionStart / UserPromptSubmit / PreToolUse / PostToolUse(Failure)）。 */
export function contextOutput(eventName: string, text: string): string {
  return text ? JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext: text } }) : '';
}

/** Stop：让 Agent 继续一步（调用 capture_memory）。SessionEnd 不能阻止，返回空。 */
export function stopOutput(eventName: string, reason: string): string {
  return eventName === 'Stop' && reason ? JSON.stringify({ decision: 'block', reason }) : '';
}
