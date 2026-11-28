import type { InternalEvent } from './recall';
import type { HookInput } from './transcript';
import { editedPaths, toolRunFrom } from './transcript';

/**
 * Gemini CLI hook 适配（项目级 .gemini/settings.json 的 hooks）。
 *
 * 依据（Gemini CLI 官方 hooks 文档，按记忆整理；本机未装 gemini，未能用 --help 核对）：
 * - stdin 是 JSON，公共字段 session_id / transcript_path / cwd / hook_event_name / timestamp，与 Claude Code 同形；
 *   BeforeAgent 带 prompt；BeforeTool / AfterTool 带 tool_name / tool_input，AfterTool 另带 tool_response。
 * - 能注入上下文的事件：SessionStart、BeforeAgent（附在本轮提示后）、AfterTool（附在工具结果后），
 *   输出 { hookSpecificOutput: { hookEventName, additionalContext } }。
 * - BeforeTool 的输出只有放行 / 拒绝 / 改写参数，【不确定】是否支持 additionalContext，所以改文件的召回放在
 *   AfterTool（write_file / replace 之后），语义上是"改后召回"：Agent 看到第一次改动的结果时同时看到相关记忆。
 * - SessionEnd 不能阻止退出也不能注入（只做会话判定与上报）；AfterAgent 的"拒绝并重试"格式【不确定】，未使用。
 * - 内置工具名：write_file（file_path, content）、replace（file_path, old_string, new_string）、run_shell_command（command）。
 */
export const EDIT_TOOLS = ['write_file', 'replace'];
export const SHELL_TOOLS = ['run_shell_command'];

const INJECTABLE = new Set(['SessionStart', 'BeforeAgent', 'AfterTool']);

export function canInject(eventName: string): boolean {
  return INJECTABLE.has(eventName);
}

function textOf(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(textOf).filter(Boolean).join('\n');
  if (v && typeof v === 'object' && typeof (v as any).text === 'string') return (v as any).text;
  return '';
}

/**
 * shell 的 tool_response【形态不确定】：常见为 { llmContent, returnDisplay, error? }，llmContent 里含 "Exit Code: N"。
 * 统一成 transcript.toolRunFrom 认识的 { output, exit_code }：有 Exit Code 用它；否则有 error 记 1，否则 0。
 */
export function normalize(eventName: string, input: HookInput): HookInput {
  if (eventName !== 'AfterTool' || !SHELL_TOOLS.includes(String(input.tool_name ?? ''))) return input;
  const r = input.tool_response as any;
  if (r && typeof r === 'object' && !Array.isArray(r) && ('exit_code' in r || 'exitCode' in r)) return input;
  let output = typeof r === 'string' ? r : textOf(r?.llmContent) || textOf(r?.returnDisplay) || textOf(r?.output);
  const err = r && typeof r === 'object' ? (typeof r.error === 'string' ? r.error : textOf(r.error?.message)) : '';
  if (err && !output.includes(err)) output = output ? `${output}\n${err}` : err;
  const m = /Exit Code: (\d+)/i.exec(output);
  const exit_code = m ? Number(m[1]) : err ? 1 : 0;
  return { ...input, tool_response: { output, exit_code } };
}

export function toInternal(eventName: string, input: HookInput, cwd: string): InternalEvent | null {
  switch (eventName) {
    case 'SessionStart':
      return { kind: 'session-start' };
    case 'BeforeAgent':
      return typeof input.prompt === 'string' && input.prompt.trim() ? { kind: 'prompt', text: input.prompt.slice(0, 20_000) } : null;
    case 'AfterTool': {
      const tool = String(input.tool_name ?? '');
      if (EDIT_TOOLS.includes(tool)) {
        const paths = editedPaths(input, cwd);
        return paths.length ? { kind: 'pre-edit', paths } : null;
      }
      if (SHELL_TOOLS.includes(tool)) {
        const run = toolRunFrom(input);
        return run ? { kind: 'post-tool', output: run.output } : null;
      }
      return null;
    }
    case 'SessionEnd':
      return { kind: 'session-end' };
    default:
      return null;
  }
}

export function contextOutput(eventName: string, text: string): string {
  return text && canInject(eventName) ? JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext: text } }) : '';
}

/** SessionEnd 不能让 Agent 继续；capture 提醒靠入口规则与服务端的 capture-reminder 通知。 */
export function stopOutput(_eventName: string, _reason: string): string {
  return '';
}
