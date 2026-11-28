import { isAbsolute, join } from 'node:path';
import type { ToolRun } from '@matriarch/shared/session-judge';

const OUTPUT_MAX = 20_000;

export interface HookInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, any>;
  tool_response?: any;
  error?: string;
  prompt?: string;
  stop_hook_active?: boolean;
  [k: string]: unknown;
}

function tail(s: string): string {
  return s.length > OUTPUT_MAX ? s.slice(-OUTPUT_MAX) : s;
}

function commandOf(input: HookInput): string | null {
  const c = input.tool_input?.command;
  if (typeof c === 'string') return c;
  if (Array.isArray(c) && c.every((x) => typeof x === 'string')) return c.join(' ');
  return null;
}

/** 把一次命令类工具调用整理为 ToolRun（Claude：失败走 PostToolUseFailure，error 首行 "Exit code N"）。 */
export function toolRunFrom(input: HookInput, now = new Date()): ToolRun | null {
  const command = commandOf(input);
  if (!command) return null;
  if (input.hook_event_name === 'PostToolUseFailure' || typeof input.error === 'string') {
    const err = String(input.error ?? '');
    const m = /^Exit code (\d+)/.exec(err);
    return { at: now.toISOString(), command, exitCode: m ? Number(m[1]) : 1, output: tail(err.replace(/^Exit code \d+\n?/, '')) };
  }
  const r = input.tool_response ?? {};
  const output = typeof r === 'string' ? r : [r.stdout, r.stderr, r.output, r.aggregated_output].filter((x) => typeof x === 'string').join('\n');
  const code = typeof r.exit_code === 'number' ? r.exit_code : typeof r.exitCode === 'number' ? r.exitCode : r.interrupted ? null : 0;
  return { at: now.toISOString(), command, exitCode: code, output: tail(output) };
}

const PATCH_FILE = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm;

/** 工具调用将要改动的文件（绝对路径）：file_path / path / notebook_path / apply_patch 补丁头。 */
export function editedPaths(input: HookInput, cwd: string): string[] {
  const ti = input.tool_input ?? {};
  const out: string[] = [];
  for (const k of ['file_path', 'path', 'notebook_path']) if (typeof ti[k] === 'string') out.push(ti[k]);
  if (Array.isArray(ti.paths)) out.push(...ti.paths.filter((x: unknown) => typeof x === 'string'));
  for (const k of ['input', 'patch', 'command']) {
    const v = ti[k];
    if (typeof v === 'string' && v.includes('*** ')) for (const m of v.matchAll(PATCH_FILE)) out.push(m[1]!.trim());
  }
  return [...new Set(out.map((p) => (isAbsolute(p) ? p : join(cwd, p))))];
}
