import type { Id, SourceKind } from '@matriarch/shared/types';

export interface CaptureInput {
  projectId: Id;
  source: { kind: SourceKind; ref: string };
  tool: string | null;
  diff: string;
  session?: string;
  agentSummary?: string;
  errorText?: string;
  commitMessages?: string[];
}

export const DIFF_MAX = 60_000;
export const SESSION_MAX = 40_000;
export const SESSION_TAIL = 15_000;
export const TEXT_MAX = 8_000;
const CONTEXT_LINES = 30;
const LINE_MAX = 500;
const ERROR_LINE = /error|exception|traceback|panic|failed|fatal|错误|失败|异常|报错/i;

export interface DiffFile {
  path: string;
  text: string;
  added: number;
  deleted: number;
}

/** 按 `diff --git` 切分；没有文件头的整段视为一个文件。 */
export function splitDiff(diff: string): DiffFile[] {
  if (!diff.trim()) return [];
  const parts = diff.split(/^(?=diff --git )/m).filter((p) => p.length > 0);
  return parts.map((text) => {
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(text);
    const plus = /^\+\+\+ b\/(.+)$/m.exec(text);
    const path = (plus?.[1] ?? header?.[2] ?? '').trim();
    let added = 0;
    let deleted = 0;
    for (const line of text.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) added++;
      else if (line.startsWith('-') && !line.startsWith('---')) deleted++;
    }
    return { path, text, added, deleted };
  });
}

function summarizeFile(f: DiffFile): string {
  const name = f.path || '(未知文件)';
  return `diff --git a/${name} b/${name}\n# [已截断] ${name}：+${f.added} -${f.deleted} 行\n`;
}

function truncateDiff(diff: string): { diff: string; truncated: boolean } {
  if (diff.length <= DIFF_MAX) return { diff, truncated: false };
  const files = splitDiff(diff);
  const summaries = files.map(summarizeFile);
  let reserve = summaries.reduce((n, s) => n + s.length, 0);
  let used = 0;
  const out: string[] = [];
  files.forEach((f, i) => {
    reserve -= summaries[i]!.length;
    const full = f.text.endsWith('\n') ? f.text : `${f.text}\n`;
    const piece = used + full.length + reserve <= DIFF_MAX ? full : summaries[i]!;
    out.push(piece);
    used += piece.length;
  });
  return { diff: out.join('').slice(0, DIFF_MAX), truncated: true };
}

function clipLine(line: string): string {
  return line.length > LINE_MAX ? `${line.slice(0, LINE_MAX)}…` : line;
}

/** 会话：保留报错关键行前后各 30 行的片段 + 最后 15 000 字符，总长 ≤ 40 000。 */
function truncateSession(session: string, errorText?: string): { session: string; truncated: boolean } {
  if (session.length <= SESSION_MAX) return { session, truncated: false };
  let tailStart = session.length - SESSION_TAIL;
  const nl = session.indexOf('\n', tailStart);
  if (nl !== -1 && nl < session.length - 1) tailStart = nl + 1;
  const tail = session.slice(tailStart);
  const headLines = session.slice(0, tailStart).split('\n');
  const needle = errorText?.split('\n').find((l) => l.trim())?.trim().slice(0, 120);
  const ranges: [number, number][] = [];
  headLines.forEach((line, i) => {
    if (ERROR_LINE.test(line) || (needle && line.includes(needle))) {
      const lo = Math.max(0, i - CONTEXT_LINES);
      const hi = Math.min(headLines.length - 1, i + CONTEXT_LINES);
      const last = ranges.at(-1);
      if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
      else ranges.push([lo, hi]);
    }
  });
  const marker = '\n…[已截断]…\n';
  let budget = SESSION_MAX - tail.length - marker.length;
  const snippets: string[] = [];
  for (const [lo, hi] of ranges) {
    const text = headLines.slice(lo, hi + 1).map(clipLine).join('\n');
    const cost = text.length + marker.length;
    if (cost <= budget) {
      snippets.push(text);
      budget -= cost;
    } else {
      if (budget > 200) snippets.push(text.slice(0, budget - marker.length));
      break;
    }
  }
  const head = snippets.length ? `${snippets.join(marker)}${marker}` : marker.trimStart();
  return { session: `${head}${tail}`.slice(-SESSION_MAX), truncated: true };
}

function clipText(t: string | undefined): { text: string | undefined; truncated: boolean } {
  if (t === undefined || t.length <= TEXT_MAX) return { text: t, truncated: false };
  return { text: `${t.slice(0, TEXT_MAX)}…[已截断]`, truncated: true };
}

/** 把超大的 diff/会话/说明截到模型可接受的大小。 */
export function truncateForModel(input: CaptureInput): { input: CaptureInput; truncated: boolean } {
  const d = truncateDiff(input.diff);
  const s = input.session !== undefined ? truncateSession(input.session, input.errorText) : { session: undefined, truncated: false };
  const summary = clipText(input.agentSummary);
  const err = clipText(input.errorText);
  let commits = input.commitMessages;
  let commitsTruncated = false;
  if (commits && commits.join('\n').length > TEXT_MAX) {
    commitsTruncated = true;
    const kept: string[] = [];
    let n = 0;
    for (const c of commits) {
      const clipped = clipLine(c);
      if (n + clipped.length > TEXT_MAX) break;
      kept.push(clipped);
      n += clipped.length + 1;
    }
    commits = kept;
  }
  return {
    input: { ...input, diff: d.diff, session: s.session, agentSummary: summary.text, errorText: err.text, commitMessages: commits },
    truncated: d.truncated || s.truncated || summary.truncated || err.truncated || commitsTruncated,
  };
}
