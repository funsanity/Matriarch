import { judgeSession } from '@matriarch/shared/session-judge';
import { resolveBinding } from '../config/binding';
import { enqueue } from '../local/queue';
import { RecallIndex } from '../local/recall-index';
import { ruleGuard } from '../check/rules';
import { safeName } from '../local/fs';
import { isPaused } from '../onboard/state';
import * as claude from './claude';
import * as codex from './codex';
import * as cursor from './cursor';
import * as dsh from './dsh';
import * as gemini from './gemini';
import * as pi from './pi';
import * as qoder from './qoder';
import * as trae from './trae';
import * as workbuddy from './workbuddy';
import { formatInjection, recallFor } from './recall';
import { toRepoPath } from '@matriarch/shared/triggers';
import { loadState, notePrompt, noteFiles, saveState, sessionContext } from './state';
import { toolRunFrom, type HookInput } from './transcript';

export type HookTool = 'claude' | 'codex' | 'gemini' | 'cursor' | 'qoder' | 'dsh' | 'trae' | 'workbuddy' | 'pi';
export const HOOK_TOOLS: HookTool[] = ['claude', 'codex', 'gemini', 'cursor', 'qoder', 'dsh', 'trae', 'workbuddy', 'pi'];

interface HookAdapter {
  toInternal(eventName: string, input: HookInput, cwd: string): ReturnType<typeof claude.toInternal>;
  contextOutput(eventName: string, text: string): string;
  stopOutput(eventName: string, reason: string): string;
  /** 把工具特有的输入字段规范成 Claude 形状（session_id、cwd、tool_input…）。 */
  normalize?(eventName: string, input: HookInput): HookInput;
  /** 该事件能否把文本注入 Agent 上下文；不能时只记录，不召回、不登记注入。 */
  canInject?(eventName: string): boolean;
}
const ADAPTERS: Record<HookTool, HookAdapter> = { claude, codex, gemini, cursor, qoder, dsh, trae, workbuddy, pi };
/** 映射为 pre-edit、但实际发生在编辑之后的事件（用于检查规则）。 */
const AFTER_EDIT_EVENTS = new Set(['AfterTool', 'afterFileEdit', 'PostToolUse']);
/** 读取记录与会话报告里的工具名。 */
const TOOL_NAMES: Record<HookTool, string> = { claude: 'claude-code', codex: 'codex', gemini: 'gemini-cli', cursor: 'cursor', qoder: 'qoder', dsh: 'deepseek-harness', trae: 'trae', workbuddy: 'workbuddy', pi: 'pi' };
export const HOOK_BUDGET_MS = 1200;

const INTRO = '[Matriarch] 本项目已接入团队记忆：遇到不熟悉的代码或报错时可用 search_memory 检索；问题解决并验证后用 capture_memory 记录。';

/** 处理一次 hook 调用，返回要写到 stdout 的内容（可能为空）。只读本地，不访问服务端。 */
export async function handleHook(tool: HookTool, eventName: string, rawInput: HookInput): Promise<string> {
  try {
    // matriarch pause：不注入、不记录会话
    if (isPaused()) return '';
    const adapter = ADAPTERS[tool] ?? claude;
    const event = eventName || String(rawInput?.hook_event_name ?? '');
    const input = rawInput && typeof rawInput === 'object' && adapter.normalize ? adapter.normalize(event, rawInput) : rawInput;
    if (!input || typeof input !== 'object' || typeof input.session_id !== 'string' || !input.session_id) return '';
    const cwd = typeof input.cwd === 'string' ? input.cwd : process.cwd();
    const binding = resolveBinding(cwd);
    if (!binding) return '';
    const internal = adapter.toInternal(event, { ...input, hook_event_name: event }, cwd);
    if (!internal) return '';
    const sessionKey = `${tool}-${safeName(input.session_id)}`;
    const index = RecallIndex.load(binding.project);
    const state = loadState(sessionKey);
    const toolName = TOOL_NAMES[tool] ?? tool;

    if (internal.kind === 'post-tool') {
      const run = toolRunFrom({ ...input, hook_event_name: event });
      if (run) state.runs.push(run);
    }
    if (internal.kind === 'prompt') notePrompt(state, internal.text);
    if (internal.kind === 'pre-edit') noteFiles(state, internal.paths.map((p) => toRepoPath(p, binding.repoRoot)).filter((p): p is string => !!p));

    if (internal.kind === 'session-end') {
      let out = '';
      if (index.projectId) {
        const verdict = judgeSession({ runs: state.runs, recalls: state.recalls, feedback: [], endedNormally: true, context: sessionContext(state) }, index.entries());
        const fingerprint = JSON.stringify(verdict);
        const meaningful = verdict.failThenFix || verdict.avoided.length || verdict.missed.length;
        if (meaningful && fingerprint !== state.lastReport) {
          enqueue('report', { sessionKey, tool: toolName, projectId: index.projectId, verdict }, binding.profile.name);
          state.lastReport = fingerprint;
        }
        const ftf = verdict.failThenFix;
        if (ftf && input.stop_hook_active !== true && !state.hinted.includes(ftf.command)) {
          state.hinted.push(ftf.command);
          out = adapter.stopOutput(event, `[Matriarch] 本次会话先失败后修好：${ftf.command}。若问题已解决且已验证，请调用 capture_memory 记录（diff_scope 按实际改动选择）；未验证则无需记录。`);
        }
      }
      saveState(sessionKey, state);
      return out;
    }

    const records = adapter.canInject?.(event) === false ? [] : recallFor(internal, { binding, state, index });
    let text = formatInjection(records, index.entries());
    // 三期：刚改的文件命中检查规则 → 上报 pit-recurred，能注入的工具把护栏文本放在最前（预算 300 毫秒，超时跳过）。
    // 编辑完成的事件：PostToolUse（Claude / Codex）、AfterTool（Gemini）、afterFileEdit（Cursor，不能注入，只记录与上报）。
    const edited = internal.kind === 'post-tool' ? internal.paths : internal.kind === 'pre-edit' && AFTER_EDIT_EVENTS.has(event) ? internal.paths : undefined;
    if (edited?.length) {
      const guard = await ruleGuard(binding, index, state.hinted, edited);
      if (guard && adapter.canInject?.(event) !== false) text = text ? `${guard}\n${text}` : guard;
    }
    if (records.length) {
      state.recalls.push(...records);
      state.injectedIds.push(...records.map((r) => r.memoryId));
      enqueue('reads', {
        projectId: index.projectId ?? undefined,
        entries: [{ sessionKey, tool: toolName, at: new Date().toISOString(), kind: 'inject', memoryIds: records.map((r) => r.memoryId), reason: records[0]!.reason, recallKind: records[0]!.kind }],
      }, binding.profile.name);
    }
    if (internal.kind === 'session-start' && index.projectId) text = text ? `${INTRO}\n${text}` : INTRO;
    saveState(sessionKey, state);
    return adapter.contextOutput(event, text);
  } catch {
    return '';
  }
}

/** 进程入口：总预算 1.2 秒（含启动约 1.5 秒内），超时或任何异常 → 无输出、退出 0。 */
export async function runHookProcess(tool: string, eventName: string): Promise<never> {
  const timer = setTimeout(() => process.exit(0), HOOK_BUDGET_MS);
  try {
    if (!HOOK_TOOLS.includes(tool as HookTool) || isPaused()) process.exit(0);
    const raw = await Bun.stdin.text();
    const delay = Number(process.env.MATRIARCH_HOOK_TEST_DELAY_MS ?? 0);
    if (delay > 0) await Bun.sleep(delay);
    let input: HookInput;
    try {
      input = JSON.parse(raw);
    } catch {
      process.exit(0);
    }
    const out = await handleHook(tool as HookTool, eventName, input);
    clearTimeout(timer);
    if (out) process.stdout.write(`${out}\n`);
  } catch {
    // 吞掉一切异常
  }
  process.exit(0);
}
