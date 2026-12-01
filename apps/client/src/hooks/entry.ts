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
import { formatInjection, recallFor, type RemoteHit } from './recall';
import { fetchPromptHits, remoteTimeoutMs } from './remote';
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

/**
 * 处理一次 hook 调用，返回要写到 stdout 的内容（可能为空）。基本只读本地，不访问服务端；
 * 唯一例外是提示词事件的语义检索：服务端开启 promptSemantic 时，与本机匹配并行 POST /recall/prompt
 * （提示词只在请求体里），超时 = min(600, 截止时刻 − 现在 − 150) 毫秒，失败或超时按纯本机结果，不进离线队列。
 * opts.deadlineAt：整个 hook 的截止时刻（毫秒时间戳），缺省为现在 + HOOK_BUDGET_MS。
 */
export async function handleHook(tool: HookTool, eventName: string, rawInput: HookInput, opts: { deadlineAt?: number } = {}): Promise<string> {
  const deadlineAt = opts.deadlineAt ?? Date.now() + HOOK_BUDGET_MS;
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
    const canInject = adapter.canInject?.(event) !== false;
    const state = loadState(sessionKey);
    // 检索档位在会话开始时记下，之后同一会话不变（没经过会话开始的会话在第一次事件时补记）
    state.tier ??= index.tier;
    // 提示词语义检索：先发出请求（带会话档位），再做本机匹配，最后合并（失败 / 超时 → []）
    const remoteP: Promise<RemoteHit[]> =
      internal.kind === 'prompt' && canInject && index.promptSemantic && index.projectId
        ? fetchPromptHits(binding, index, internal.text, remoteTimeoutMs(deadlineAt), state.tier)
        : Promise.resolve([]);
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

    const remote = await remoteP;
    const plan = canInject ? recallFor(internal, { binding, state, index, remote }) : { confirmed: [], maybe: [] };
    // 服务端独有的条目（本地索引还没有）也要能显示
    const entries = index.entries();
    for (const h of remote) if (!index.get(h.entry.id)) entries.push(h.entry);
    let text = formatInjection(plan, entries, index.projectId);
    // 三期：刚改的文件命中检查规则 → 上报 pit-recurred，能注入的工具把护栏文本放在最前（预算 300 毫秒，超时跳过）。
    // 编辑完成的事件：PostToolUse（Claude / Codex）、AfterTool（Gemini）、afterFileEdit（Cursor，不能注入，只记录与上报）。
    const edited = internal.kind === 'post-tool' ? internal.paths : internal.kind === 'pre-edit' && AFTER_EDIT_EVENTS.has(event) ? internal.paths : undefined;
    if (edited?.length) {
      const guard = await ruleGuard(binding, index, state.hinted, edited);
      if (guard && adapter.canInject?.(event) !== false) text = text ? `${guard}\n${text}` : guard;
    }
    const records = plan.confirmed;
    if (records.length) {
      state.recalls.push(...records);
      state.injectedIds.push(...records.map((r) => r.memoryId));
      enqueue('reads', {
        projectId: index.projectId ?? undefined,
        entries: [{ sessionKey, tool: toolName, at: new Date().toISOString(), kind: 'inject', memoryIds: records.map((r) => r.memoryId), reason: records[0]!.reason, recallKind: records[0]!.kind }],
      }, binding.profile.name);
    }
    // 可能相关：记入会话（判漏召回时算已召回、本会话不再重复列出），不计注入上限、不记读取
    if (plan.maybe.length) {
      state.recalls.push(...plan.maybe);
      state.mentionedIds.push(...plan.maybe.map((r) => r.memoryId).filter((id) => !state.mentionedIds.includes(id)));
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
  // 预算从进程启动算起（含 Bun 启动），而不是从这里
  const deadlineAt = performance.timeOrigin + HOOK_BUDGET_MS;
  const timer = setTimeout(() => process.exit(0), Math.max(0, deadlineAt - Date.now()));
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
    const out = await handleHook(tool as HookTool, eventName, input, { deadlineAt });
    clearTimeout(timer);
    if (out) process.stdout.write(`${out}\n`);
  } catch {
    // 吞掉一切异常
  }
  process.exit(0);
}
