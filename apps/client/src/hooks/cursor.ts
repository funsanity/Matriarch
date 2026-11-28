import type { InternalEvent } from './recall';
import type { HookInput } from './transcript';
import { editedPaths } from './transcript';

/**
 * Cursor hook 适配（项目级 .cursor/hooks.json，version 1）。
 *
 * 依据（Cursor 官方 hooks 文档，按记忆整理；本机未装 cursor-agent，未能用 --help 核对）：
 * - stdin 公共字段 conversation_id / generation_id / hook_event_name / workspace_roots（没有 session_id 与 cwd，这里规范化）。
 * - beforeSubmitPrompt：输入 prompt / attachments；输出 { continue: boolean }，【不能】往对话里加上下文。
 * - afterFileEdit：输入 file_path / edits[]；纯通知，没有可被 Agent 读到的输出。
 * - stop：输入 status / loop_count；新版本可回 followup_message 让 Agent 继续【不确定各版本是否支持】，未使用。
 * 三个事件都不能注入上下文 → 只做记录（提示词、改过的文件、会话结束判定），不召回、不登记"已注入"；
 * 召回级别标为 rules（入口规则 .cursor/rules/matriarch.mdc + MCP 主动检索）。
 * 新版 Cursor 另有 sessionStart / postToolUse 等事件，据称可回 additional_context【未核实】，核实后可升级为 hook 级别。
 */
export const CURSOR_EVENTS = ['beforeSubmitPrompt', 'afterFileEdit', 'stop'] as const;

export function canInject(_eventName: string): boolean {
  return false;
}

export function normalize(eventName: string, input: HookInput): HookInput {
  const roots = Array.isArray(input.workspace_roots) ? (input.workspace_roots as unknown[]).filter((x): x is string => typeof x === 'string') : [];
  const out: HookInput = { ...input };
  if (typeof out.session_id !== 'string' && typeof input.conversation_id === 'string') out.session_id = input.conversation_id;
  if (typeof out.cwd !== 'string' && roots[0]) out.cwd = roots[0];
  if (eventName === 'afterFileEdit' && typeof input.file_path === 'string') out.tool_input = { file_path: input.file_path };
  if (eventName === 'stop' && typeof input.loop_count === 'number') out.stop_hook_active = input.loop_count > 0;
  return out;
}

export function toInternal(eventName: string, input: HookInput, cwd: string): InternalEvent | null {
  switch (eventName) {
    case 'beforeSubmitPrompt':
      return typeof input.prompt === 'string' && input.prompt.trim() ? { kind: 'prompt', text: input.prompt.slice(0, 20_000) } : null;
    case 'afterFileEdit': {
      const paths = editedPaths(input, cwd);
      return paths.length ? { kind: 'pre-edit', paths } : null;
    }
    case 'stop':
      return { kind: 'session-end' };
    default:
      return null;
  }
}

/** beforeSubmitPrompt 必须明确放行；其他事件无输出。 */
export function contextOutput(eventName: string, _text: string): string {
  return eventName === 'beforeSubmitPrompt' ? JSON.stringify({ continue: true }) : '';
}

export function stopOutput(_eventName: string, _reason: string): string {
  return '';
}
