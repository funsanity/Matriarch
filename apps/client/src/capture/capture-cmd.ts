import { isVerificationMissing } from '@matriarch/shared/verification';
import type { Id, Memory } from '@matriarch/shared/types';
import { Api, ApiError, ApiUnavailable, MODEL_CALL_TIMEOUT_MS } from '../api/client';
import { resolveBinding } from '../config/binding';
import { RecallIndex } from '../local/recall-index';
import { resolveProjectId } from '../local/sync';
import { PersonalStore, emptyBody } from '../personal/store';
import { collectDiff, scopeError, type DiffScope } from './git';
import { listSessions, readSessionExcerpt } from './sessions';

export interface CaptureIo {
  cwd: string;
  out(line: string): void;
  err(line: string): void;
  choose?(question: string, options: string[]): Promise<string>;
}

interface DraftView {
  id: Id;
  worth: boolean;
  reasonIfNot?: string;
  candidate?: Omit<Memory, 'id' | 'status' | 'version' | 'review' | 'approvedBy' | 'createdAt' | 'updatedAt' | 'expiresAt' | 'mergedInto'>;
  similar: { id: Id; title: string; suggestThread: boolean }[];
  truncated: boolean;
}

const LABELS: [keyof Memory['body'], string][] = [
  ['problem', '问题'], ['cause', '原因'], ['attempts', '尝试过'], ['solution', '解决办法'], ['verification', '验证'], ['limits', '限制'],
];

export function parseScope(args: string[]): DiffScope | string {
  if (args.includes('--uncommitted')) return { kind: 'uncommitted' };
  const ci = args.indexOf('--commit');
  if (ci !== -1) {
    const next = args[ci + 1];
    const scope: DiffScope = next && !next.startsWith('--') ? { kind: 'commit', sha: next } : { kind: 'commit' };
    return scopeError(scope) ?? scope;
  }
  const ri = args.indexOf('--range');
  if (ri !== -1) {
    const [from, to] = (args[ri + 1] ?? '').split('..');
    if (!from || !to) return '需要 --range <起>..<止>';
    const scope: DiffScope = { kind: 'range', from, to };
    return scopeError(scope) ?? scope;
  }
  return '需要 --uncommitted、--commit [sha] 或 --range a..b 之一';
}

function preview(d: DraftView, io: CaptureIo): void {
  const c = d.candidate!;
  io.out(`\n候选记忆：${c.title}\n${c.summary}\n`);
  for (const [k, label] of LABELS) if (c.body[k]?.trim()) io.out(`【${label}】${c.body[k]}`);
  if (c.triggers.files.length) io.out(`相关文件：${c.triggers.files.join('、')}`);
  if (c.triggers.errorSignatures.length) io.out(`错误特征：${c.triggers.errorSignatures.join(' | ')}`);
  if (d.similar.length) io.out(`相似记忆：${d.similar.map((s) => `${s.title}${s.suggestThread ? '（建议追加到问题线）' : ''}`).join('、')}`);
  if (d.truncated) io.out('（输入过大，已截断后生成）');
}

/** 终端编号选择（非交互时默认最后一项"丢弃"）。 */
async function ttyChoose(question: string, options: string[]): Promise<string> {
  if (!process.stdin.isTTY) return options.at(-1)!;
  console.log(`${question}\n${options.map((o, i) => `  ${i + 1}. ${o}`).join('\n')}`);
  for await (const line of console) {
    const n = Number(String(line).trim());
    if (n >= 1 && n <= options.length) return options[n - 1]!;
    console.log(`请输入 1–${options.length}`);
  }
  return options.at(-1)!;
}

function describe(err: unknown): string {
  if (err instanceof ApiUnavailable) return '服务端不可达，请稍后再试';
  if (err instanceof ApiError) return `${err.code}：${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/** matriarch capture --uncommitted|--commit [sha]|--range a..b [--session <id>] */
export async function captureCommand(args: string[], io: CaptureIo): Promise<number> {
  const binding = resolveBinding(io.cwd);
  if (!binding) {
    io.err('当前目录未绑定项目');
    return 1;
  }
  const scope = parseScope(args);
  if (typeof scope === 'string') {
    io.err(scope);
    return 2;
  }
  const { diff, commits } = collectDiff(binding.repoRoot, scope);
  if (!diff.trim()) {
    io.out('没有改动（diff 为空）。');
    return 0;
  }
  let session: string | undefined;
  const si = args.indexOf('--session');
  if (si !== -1) {
    const ref = listSessions(binding.repoRoot).find((x) => x.id === args[si + 1]);
    if (!ref) {
      io.err(`找不到会话 ${args[si + 1] ?? ''}`);
      return 1;
    }
    session = readSessionExcerpt(ref);
  }
  const api = new Api(binding.profile, { timeoutMs: MODEL_CALL_TIMEOUT_MS });
  try {
    const index = RecallIndex.load(binding.project);
    const projectId = await resolveProjectId(api, index);
    index.save();
    io.out('正在生成候选（可能需要一两分钟）…');
    const { draft } = await api.post<{ draft: DraftView }>('/drafts', {
      projectId, source: { kind: 'cli', ref: commits[0]?.sha ?? '' }, tool: null, diff, session, commitMessages: commits.map((c) => c.message),
    });
    if (!draft.worth || !draft.candidate) {
      io.out(`不值得记录：${draft.reasonIfNot ?? ''}`);
      return 0;
    }
    preview(draft, io);
    const canShare = !isVerificationMissing(draft.candidate.body.verification);
    if (!canShare) io.out('\n验证结果为空或"未验证"，不能共享；可先存为个人记忆，验证后再共享。');
    const options = canShare ? ['共享', '只存为个人记忆', '丢弃'] : ['只存为个人记忆', '丢弃'];
    const ai = args.indexOf('--action');
    const ACTIONS: Record<string, string> = { share: '共享', personal: '只存为个人记忆', discard: '丢弃' };
    const scripted = ai === -1 ? undefined : ACTIONS[args[ai + 1] ?? ''];
    if (ai !== -1 && (!scripted || !options.includes(scripted))) {
      await api.post(`/drafts/${draft.id}/discard`).catch(() => undefined);
      io.err(scripted ? `不能执行「${scripted}」：验证结果缺失` : '--action 只能是 share、personal 或 discard');
      return 2;
    }
    const choice = scripted ?? (await (io.choose ?? ttyChoose)('要怎么处理？', options));
    if (choice === '共享') {
      const r = await api.post<any>(`/drafts/${draft.id}/share`, {});
      if (r.kind === 'pending') io.out(`已共享，待批准（${r.memoryId}）`);
      else if (r.kind === 'active') io.out(`已共享并生效（${r.memoryId}）`);
      else io.out(`审查未通过（${r.score} 分）：${r.comments}\n候选已退回到消息中心，可存为个人记忆。`);
    } else if (choice === '只存为个人记忆') {
      const c = draft.candidate;
      const p = PersonalStore.save(binding.project, { title: c.title, summary: c.summary, body: { ...emptyBody(), ...c.body }, evidence: c.evidence });
      await api.post(`/drafts/${draft.id}/discard`).catch(() => undefined);
      io.out(`已存为个人记忆（仅本机）：${p.file}`);
    } else {
      await api.post(`/drafts/${draft.id}/discard`).catch(() => undefined);
      io.out('已丢弃。');
    }
    return 0;
  } catch (err) {
    io.err(`创建失败：${describe(err)}`);
    return 1;
  }
}
