import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Api, ApiError, ApiUnavailable, MODEL_CALL_TIMEOUT_MS } from '../api/client';
import { resolveBinding, type Binding } from '../config/binding';
import { RecallIndex } from '../local/recall-index';
import { resolveProjectId } from '../local/sync';
import { collectImportCandidates, type ImportCandidate } from './sources';

export interface ImportIo {
  cwd: string;
  out(line: string): void;
  err(line: string): void;
  confirm?(question: string): Promise<boolean>;
}

export interface ImportTally { pending: number; active: number; notWorth: number; returned: number; failed: number; queued: number }

const DEFAULT_GIT = 50;
const MAX_GIT = 1000;
const LABEL: Record<ImportCandidate['kind'], string> = { doc: '文档', 'fix-commit': '修复提交', 'agent-memory': 'Agent 记忆' };
const USAGE = '用法：matriarch import [--docs] [--git <N>] [--agent-memory <路径>] [--dry-run] [--yes]';

/** 从标准输入读一行；y / yes / 是 视为同意，其余（含输入结束）视为取消。 */
export async function confirmFromStdin(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
  return new Promise((done) => {
    let answered = false;
    rl.once('close', () => { if (!answered) done(false); });
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      done(/^(y|yes|是)$/i.test(answer.trim()));
    });
  });
}

const firstLine = (s: string) => s.split('\n').find((l) => l.trim())?.trim().slice(0, 80) ?? '';
const describeCandidate = (c: ImportCandidate) => `${LABEL[c.kind]}  ${c.kind === 'fix-commit' ? c.ref.slice(0, 8) : c.ref}  ${firstLine(c.text)}`;

/** 交给生成 AI 的"Agent 自述"：说明来自冷启动导入；文档 / Agent 记忆附原文（提交说明另走 commitMessages）。 */
function summaryFor(c: ImportCandidate): string {
  if (c.kind === 'fix-commit') return `冷启动导入：Git 历史中的修复类提交 ${c.ref}（提交说明与 diff 见下）。`;
  return `冷启动导入：${c.kind === 'doc' ? `仓库文档 ${c.ref}` : `成员本地 Agent 记忆 ${c.ref}`}。以下是原文，只有其中已解决且有验证依据的经验才值得记录。\n\n${c.text}`;
}

function describeError(err: unknown): string {
  if (err instanceof ApiUnavailable) return '服务端不可达';
  if (err instanceof ApiError) return `${err.code}：${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

export function formatTally(t: ImportTally): string {
  return `导入完成：入库待批准 ${t.pending}、直接生效 ${t.active}、不值得 ${t.notWorth}、退回 ${t.returned}、失败 ${t.failed}${t.queued ? `、已排队 ${t.queued}（AI 处理已暂停，恢复后自动处理）` : ''}`;
}

/** 逐个候选经 POST /capture（source.kind = import）走标准流水线；先显示预计调用次数并确认。 */
export async function runImport(binding: Binding, candidates: ImportCandidate[], io: ImportIo, opts: { dryRun?: boolean; yes?: boolean } = {}): Promise<{ code: number; tally: ImportTally | null }> {
  if (candidates.length === 0) {
    io.out('没有找到可导入的候选。');
    return { code: 0, tally: null };
  }
  for (const c of candidates) io.out(`  ${describeCandidate(c)}`);
  const n = candidates.length;
  io.out(`共 ${n} 个候选，预计模型调用 ≤ ${2 * n} 次（每个候选生成 1 次、审查 ≤ 1 次）。`);
  if (opts.dryRun) return { code: 0, tally: null };
  if (!opts.yes && !(await (io.confirm ?? confirmFromStdin)('确认导入？[y/N] '))) {
    io.out('已取消。');
    return { code: 0, tally: null };
  }

  const api = new Api(binding.profile, { timeoutMs: MODEL_CALL_TIMEOUT_MS });
  let projectId: string;
  try {
    const index = RecallIndex.load(binding.project);
    projectId = await resolveProjectId(api, index);
    index.save();
    const q = await api.get<{ used: number; limit: number }>('/capture/quota', { project: projectId });
    if (q.limit - q.used < n) io.out(`注意：今日本项目创建额度还剩 ${Math.max(0, q.limit - q.used)} 次，超出的候选会失败；可用 --git <N> 缩小范围分批导入，或请管理员在设置中调高每日创建上限。`);
  } catch (err) {
    io.err(`导入失败：${describeError(err)}`);
    return { code: 1, tally: null };
  }

  const tally: ImportTally = { pending: 0, active: 0, notWorth: 0, returned: 0, failed: 0, queued: 0 };
  for (let i = 0; i < n; i++) {
    const c = candidates[i]!;
    const head = `[${i + 1}/${n}] ${LABEL[c.kind]} ${c.kind === 'fix-commit' ? c.ref.slice(0, 8) : c.ref}`;
    try {
      const r = await api.post<any>('/capture', {
        projectId,
        source: { kind: 'import', ref: c.kind === 'agent-memory' ? `agent-memory:${c.ref}` : c.ref },
        tool: null,
        diff: c.diff,
        agentSummary: summaryFor(c),
        ...(c.commitMessages ? { commitMessages: c.commitMessages } : {}),
      });
      if (r.kind === 'pending') { tally.pending++; io.out(`${head}：入库，待批准（${r.memoryId}）`); }
      else if (r.kind === 'active') { tally.active++; io.out(`${head}：已生效（${r.memoryId}）`); }
      else if (r.kind === 'not-worth') { tally.notWorth++; io.out(`${head}：不值得记录${r.reason ? `（${r.reason}）` : ''}`); }
      else if (r.kind === 'returned') { tally.returned++; io.out(`${head}：审查未通过（${r.score} 分），已退回到消息中心`); }
      else if (r.kind === 'queued') { tally.queued++; io.out(`${head}：AI 处理已暂停，已排队`); }
      else { tally.failed++; io.out(`${head}：未知结果 ${JSON.stringify(r)}`); }
    } catch (err) {
      tally.failed++;
      io.err(`${head}：失败（${describeError(err)}）`);
      // 额度用尽或服务端不可达时，后面的候选同样会失败：停下并计入失败
      if (err instanceof ApiUnavailable || (err instanceof ApiError && err.code === 'QUOTA_EXCEEDED')) {
        const rest = n - i - 1;
        if (rest > 0) io.err(`已停止，剩余 ${rest} 个候选未导入。`);
        tally.failed += rest;
        break;
      }
    }
  }
  io.out(formatTally(tally));
  return { code: tally.failed > 0 ? 1 : 0, tally };
}

/** matriarch import [--docs] [--git <N>] [--agent-memory <路径>] [--dry-run] [--yes] */
export async function importCommand(args: string[], io: ImportIo): Promise<number> {
  const o = parseArgs({
    args,
    options: { docs: { type: 'boolean' }, git: { type: 'string' }, 'agent-memory': { type: 'string' }, 'dry-run': { type: 'boolean' }, yes: { type: 'boolean' } },
    allowPositionals: true,
    strict: false,
  }).values as Record<string, string | boolean | undefined>;
  if (o.git !== undefined && (typeof o.git !== 'string' || !/^\d+$/.test(o.git) || Number(o.git) < 1 || Number(o.git) > MAX_GIT)) {
    io.err(`--git 需要 1–${MAX_GIT} 之间的整数\n${USAGE}`);
    return 2;
  }
  if (o['agent-memory'] !== undefined && typeof o['agent-memory'] !== 'string') {
    io.err(`--agent-memory 需要路径\n${USAGE}`);
    return 2;
  }
  const binding = resolveBinding(io.cwd);
  if (!binding) {
    io.err('当前目录未绑定项目');
    return 1;
  }
  const both = !o.docs && o.git === undefined;
  const agentMemory = typeof o['agent-memory'] === 'string' ? resolve(io.cwd, o['agent-memory']) : undefined;
  if (agentMemory && !existsSync(agentMemory)) {
    io.err(`找不到 Agent 记忆路径：${agentMemory}`);
    return 1;
  }
  const candidates = collectImportCandidates(binding.repoRoot, {
    docs: both || !!o.docs,
    git: both ? DEFAULT_GIT : typeof o.git === 'string' ? Number(o.git) : undefined,
    agentMemory,
  });
  return (await runImport(binding, candidates, io, { dryRun: !!o['dry-run'], yes: !!o.yes })).code;
}
