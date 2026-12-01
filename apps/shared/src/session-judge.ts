import { matchErrors } from './triggers';
import type { FeedbackValue, Id, RecallEntry, RecallRecord } from './types';

export interface ToolRun { at: string; command: string; exitCode: number | null; output: string }
export interface SessionTrace {
  runs: ToolRun[];
  recalls: RecallRecord[];
  feedback: { memoryId: Id; value: FeedbackValue }[];
  endedNormally: boolean;
  /** 会话上下文（漏召回自学习用）：任务描述（前几条提示词）与改过的仓库相对路径。 */
  context?: { task: string; files: string[] };
}
export interface SessionVerdict {
  failThenFix: { command: string; errorText: string } | null;
  avoided: Id[];
  missed: { memoryId: Id; at: string; errorText: string; files?: string[]; task?: string }[];
}

const KEY_LINE = /error|exception|failed|cannot|not found|错误|失败|异常/i;

function failed(r: ToolRun): boolean {
  if (r.exitCode !== null) return r.exitCode !== 0;
  return KEY_LINE.test(r.output);
}

/** "同一命令"：首个词 + 去掉路径与数字后的其余参数。 */
function commandKey(command: string): string {
  const [head = '', ...rest] = command.trim().split(/\s+/);
  const args = rest.filter((a) => !a.includes('/') && !/^\d+$/.test(a));
  return [head, ...args].join(' ');
}

function findFailThenFix(runs: ToolRun[]): SessionVerdict['failThenFix'] {
  let result: SessionVerdict['failThenFix'] = null;
  runs.forEach((r, i) => {
    if (!failed(r)) return;
    const key = commandKey(r.command);
    const fix = runs.slice(i + 1).find((later) => later.exitCode === 0 && commandKey(later.command) === key);
    if (fix) result = { command: fix.command, errorText: r.output.slice(0, 2000) };
  });
  return result;
}

const ts = (s: string) => Date.parse(s);

export function judgeSession(trace: SessionTrace, entries: RecallEntry[]): SessionVerdict {
  const runs = [...trace.runs].sort((a, b) => ts(a.at) - ts(b.at));

  // 每条记忆错误特征首次出现的运行
  const firstHit = new Map<Id, ToolRun>();
  for (const r of runs) {
    for (const { entry } of matchErrors(r.output, entries)) {
      if (!firstHit.has(entry.id)) firstHit.set(entry.id, r);
    }
  }

  const firstRecall = new Map<Id, number>();
  for (const rec of trace.recalls) {
    const at = ts(rec.at);
    const prev = firstRecall.get(rec.memoryId);
    if (prev === undefined || at < prev) firstRecall.set(rec.memoryId, at);
  }

  // 会话开始注入的收藏不针对本次操作、「可能相关」只列了标题：都不计入复用（仍用于判断是否漏召回）
  const targeted = new Set(trace.recalls.filter((r) => r.kind !== 'session-start' && r.kind !== 'maybe').map((r) => r.memoryId));
  const avoided: Id[] = [];
  for (const id of firstRecall.keys()) {
    if (firstHit.has(id) || !targeted.has(id)) continue;
    const fb = trace.feedback.filter((f) => f.memoryId === id).map((f) => f.value);
    if (fb.includes('wrong') || fb.includes('useless')) continue;
    if (fb.includes('useful') || trace.endedNormally) avoided.push(id);
  }

  const missed: SessionVerdict['missed'] = [];
  for (const [id, run] of firstHit) {
    const recalledAt = firstRecall.get(id);
    if (recalledAt === undefined || recalledAt >= ts(run.at)) {
      missed.push({ memoryId: id, at: run.at, errorText: run.output.slice(0, 2000), ...(trace.context ? { files: trace.context.files, task: trace.context.task } : {}) });
    }
  }

  return { failThenFix: findFailThenFix(runs), avoided, missed };
}
