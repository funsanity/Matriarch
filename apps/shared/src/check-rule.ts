import { splitLines } from './portable';
import type { CheckRule } from './types';

/** 规则约束（设计 §7.6、三期 Global Constraints）。 */
export const RULE_PATTERN_MAX = 300;
export const RULE_MESSAGE_MAX = 300;
export const RULE_FILES_MAX = 20;
/** 扫描只看 ≤ 512 KB 的文本文件。 */
export const RULE_FILE_MAX_BYTES = 512 * 1024;
/** 每行最多匹配前 2000 个字符（极长的行多为压缩产物）。 */
export const RULE_LINE_MAX = 2000;
export const EXCERPT_MAX = 200;

export type RuleCheck = { ok: true; rule: CheckRule } | { ok: false; reason: string };

const FLAGS: Record<string, CheckRule['flags']> = { '': undefined, i: 'i', m: 'm', im: 'im', mi: 'im' };

/** 匹配（几乎）所有文件的 glob：只由 * 与 / 组成，或 *.* / ** /*.* 这类不限扩展名的写法。 */
function tooBroad(glob: string): boolean {
  return /^[*/]+$/.test(glob) || /^[*/]*\*\.\*$/.test(glob);
}

type Quant = { len: number; unbounded: boolean } | null;

/** p[j] 起的量词（*、+、?、{n}、{n,}、{n,m}，可带懒惰 ?）；unbounded 表示可重复多于一次。 */
function quantAt(p: string, j: number): Quant {
  const c = p[j];
  if (c === '*' || c === '+') return { len: 1 + (p[j + 1] === '?' ? 1 : 0), unbounded: true };
  if (c === '?') return { len: 1 + (p[j + 1] === '?' ? 1 : 0), unbounded: false };
  if (c === '{') {
    const m = /^\{(\d+)(,(\d*))?\}\??/.exec(p.slice(j));
    if (!m) return null;
    const max = m[2] === undefined ? Number(m[1]) : m[3] === '' ? Infinity : Number(m[3]);
    return { len: m[0].length, unbounded: max > 1 };
  }
  return null;
}

/** 跳过字符类 [...]，返回其后的下标。 */
function skipClass(p: string, i: number): number {
  i++;
  if (p[i] === '^') i++;
  if (p[i] === ']') i++;
  while (i < p.length && p[i] !== ']') i += p[i] === '\\' ? 2 : 1;
  return i + 1;
}

const GROUP_PREFIX = /^\?(?::|=|!|<=|<!|<[A-Za-z_$][\w$]*>)/;
const NESTED = '规则不能使用嵌套量词或被量词修饰的分支（如 (a+)+、(a|a)*），会导致灾难性回溯';

/**
 * 静态检查正则写法：反向引用；被无界量词修饰、内部又含量词或分支的分组（`(a+)+`、`(a*)*`、`(a|a)*` 一类，
 * 灾难性回溯的典型写法）。字符类与转义里的括号不算。返回原因或 null。
 */
function unsafePattern(p: string): string | null {
  // inner：分组内部含量词或分支
  const stack: { inner: boolean }[] = [{ inner: false }];
  let i = 0;
  while (i < p.length) {
    const c = p[i]!;
    const top = stack[stack.length - 1]!;
    if (c === '(') {
      stack.push({ inner: false });
      i++;
      const m = p[i] === '?' ? GROUP_PREFIX.exec(p.slice(i)) : null;
      if (m) i += m[0].length;
      continue;
    }
    if (c === '|') {
      top.inner = true;
      i++;
      continue;
    }
    if (c === ')') {
      const g = stack.length > 1 ? stack.pop()! : top;
      const parent = stack[stack.length - 1]!;
      i++;
      const q = quantAt(p, i);
      if (q?.unbounded && g.inner) return NESTED;
      if (q || g.inner) parent.inner = true;
      if (q) i += q.len;
      continue;
    }
    if (c === '[') i = skipClass(p, i);
    else if (c === '\\') {
      const n = p[i + 1] ?? '';
      if (/[1-9]/.test(n) || (n === 'k' && p[i + 2] === '<')) return '规则不能使用反向引用';
      i += 2;
    } else i++;
    const q = quantAt(p, i);
    if (q) {
      top.inner = true;
      i += q.len;
    }
  }
  return null;
}

/**
 * 校验并规范化一条检查规则：kind 只能是 regex；pattern 非空、≤ 300 字符、能编译、不含反向引用与嵌套量词、不匹配空串；
 * flags 只能是 i / m / im；files 为 1–20 个仓库相对 glob，不能是 `**\/*`、`*` 这类匹配所有文件的写法；message 必填。
 */
export function validateRule(r: unknown): RuleCheck {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { ok: false, reason: '规则格式无效' };
  const o = r as Record<string, unknown>;
  if (o.kind !== 'regex') return { ok: false, reason: '规则 kind 只能是 regex' };
  if (typeof o.pattern !== 'string' || !o.pattern.trim()) return { ok: false, reason: '规则 pattern 不能为空' };
  const pattern = o.pattern;
  if (pattern.length > RULE_PATTERN_MAX) return { ok: false, reason: `规则 pattern 超过 ${RULE_PATTERN_MAX} 字符` };
  const rawFlags = o.flags === undefined || o.flags === null ? '' : o.flags;
  if (typeof rawFlags !== 'string' || !(rawFlags in FLAGS)) return { ok: false, reason: '规则 flags 只能是 i、m 或 im' };
  const flags = FLAGS[rawFlags];
  if (!Array.isArray(o.files) || o.files.length === 0) return { ok: false, reason: '规则 files 不能为空' };
  if (o.files.length > RULE_FILES_MAX) return { ok: false, reason: `规则 files 最多 ${RULE_FILES_MAX} 个` };
  const files: string[] = [];
  for (const f of o.files) {
    if (typeof f !== 'string' || !f.trim()) return { ok: false, reason: '规则 files 含空值' };
    const g = f.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (g.startsWith('/') || /^[a-zA-Z]:/.test(g) || g.split('/').includes('..')) return { ok: false, reason: `规则 files 只能是仓库内的相对路径：${f}` };
    if (tooBroad(g)) return { ok: false, reason: `规则 files 过宽（匹配所有文件）：${f}` };
    files.push(g);
  }
  if (typeof o.message !== 'string' || !o.message.trim()) return { ok: false, reason: '规则 message 不能为空' };
  const message = o.message.trim().slice(0, RULE_MESSAGE_MAX);
  let re: RegExp;
  try {
    re = new RegExp(pattern, flags ?? '');
  } catch (err) {
    return { ok: false, reason: `规则无法编译：${err instanceof Error ? err.message : String(err)}` };
  }
  const unsafe = unsafePattern(pattern);
  if (unsafe) return { ok: false, reason: unsafe };
  if (re.test('')) return { ok: false, reason: '规则会匹配空行（过宽）' };
  return { ok: true, rule: { kind: 'regex', pattern, ...(flags ? { flags } : {}), files, message } };
}

/** 仓库相对路径是否落在规则的 files 范围内。 */
export function ruleCovers(rule: Pick<CheckRule, 'files'>, repoPath: string): boolean {
  return rule.files.some((g) => g === repoPath || new Bun.Glob(g).match(repoPath));
}

/** 前 8 KB 不含 NUL 视为文本。 */
export function isText(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return false;
  return true;
}

// ---- 隔离执行：正则在 Worker 里跑，超出预算直接终止，主线程永不被卡住 ----

export interface RegexRule { id: string; pattern: string; flags?: string }
/** 一个待查文本与要对它执行的规则 id。 */
export interface RegexFile { file: string; text: string; ruleIds: string[] }
export interface RegexHit { id: string; file: string; line: number; excerpt: string }


// Worker 先收 init（规则、截止时间），之后每收一批文件就逐行匹配，发回命中、每个查完的文件与 batch-done。
const WORKER_SOURCE = `
let res = {}, deadline = 0, maxLine = 0, excerptMax = 0;
self.onmessage = (e) => {
  const d = e.data;
  if (d.type === 'init') {
    deadline = d.deadline; maxLine = d.maxLine; excerptMax = d.excerptMax; res = {};
    for (const r of d.rules) { try { res[r.id] = new RegExp(r.pattern, r.flags || ''); } catch {} }
    return;
  }
  for (const f of d.files) {
    const lines = f.lines;
    for (const id of f.ruleIds) {
      const re = res[id];
      if (!re) continue;
      for (let i = 0; i < lines.length; i++) {
        if (Date.now() > deadline) { postMessage({ type: 'timeout' }); return; }
        let line = lines[i];
        if (line.length > maxLine) line = line.slice(0, maxLine);
        if (re.test(line)) postMessage({ type: 'hit', id, file: f.file, line: i + 1, excerpt: line.trim().slice(0, excerptMax) });
      }
    }
    postMessage({ type: 'file', file: f.file });
  }
  postMessage({ type: 'batch-done', batch: d.batch });
};`;

let workerUrl: string | null = null;

export interface RegexBatchResult { hits: RegexHit[]; done: string[]; complete: boolean }

/** 一个隔离的正则执行会话：同一个 Worker 依次处理多批文件，整个会话共用一个截止时间。 */
export interface RegexSession {
  /** 匹配一批文件。超过截止时间或 Worker 出错 → complete=false，会话随即关闭，之后的批次都返回 complete=false。 */
  run(files: RegexFile[]): Promise<RegexBatchResult>;
  close(): void;
}

/**
 * 打开正则执行会话（Worker 惰性创建）：调用方可以"读一批、匹配一批"，在 Worker 匹配上一批时读下一批，
 * 不必把所有文件先读进内存。任何异常都按未完成处理，不抛出。
 */
export function openRegexSession(rules: RegexRule[], deadline: number): RegexSession {
  let worker: Worker | null = null;
  let dead = false;
  let seq = 0;
  const close = () => {
    dead = true;
    try {
      worker?.terminate();
    } catch {
      // 已退出
    }
    worker = null;
  };
  const start = (): Worker | null => {
    if (worker || dead) return worker;
    try {
      workerUrl ??= URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'application/javascript' }));
      worker = new Worker(workerUrl);
      worker.postMessage({ type: 'init', rules, deadline, maxLine: RULE_LINE_MAX, excerptMax: EXCERPT_MAX });
    } catch {
      close();
    }
    return worker;
  };
  const run = (input: RegexFile[]): Promise<RegexBatchResult> => {
    const hits: RegexHit[] = [];
    const done: string[] = [];
    const files = input.filter((f) => f.ruleIds.length > 0);
    if (rules.length === 0 || files.length === 0) return Promise.resolve({ hits, done, complete: true });
    if (dead || Date.now() >= deadline) return Promise.resolve({ hits, done, complete: false });
    const w = start();
    if (!w) return Promise.resolve({ hits, done, complete: false });
    const batch = ++seq;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (complete: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!complete) close();
        resolve({ hits, done, complete });
      };
      const timer = setTimeout(() => finish(false), Math.max(0, deadline - Date.now()));
      w.onmessage = (e: MessageEvent) => {
        const d = e.data as { type: string; batch?: number } & RegexHit;
        if (d.type === 'hit') hits.push({ id: d.id, file: d.file, line: d.line, excerpt: d.excerpt });
        else if (d.type === 'file') done.push(d.file);
        else if (d.type === 'batch-done') finish(d.batch === batch);
        else finish(false);
      };
      w.onerror = () => finish(false);
      // 按行切分在主线程用 splitLines（CRLF / CR / LF 都算一个换行），行号与员工端其他地方一致
      const payload = files.map((f) => ({ file: f.file, ruleIds: f.ruleIds, lines: splitLines(f.text) }));
      try {
        w.postMessage({ type: 'batch', batch, files: payload });
      } catch {
        finish(false);
      }
    });
  };
  return { run, close };
}

/**
 * 在 Worker 里逐行执行正则（只看每行前 RULE_LINE_MAX 个字符）。超过 budgetMs 时终止 Worker，
 * 返回已收到的命中、已查完的文件与 complete=false。任何异常都按未完成处理，不抛出。
 */
export async function runRegexIsolated(input: { rules: RegexRule[]; files: RegexFile[] }, budgetMs: number): Promise<RegexBatchResult> {
  const files = input.files.filter((f) => f.ruleIds.length > 0);
  if (input.rules.length === 0 || files.length === 0) return { hits: [], done: [], complete: true };
  if (budgetMs <= 0) return { hits: [], done: [], complete: false };
  const session = openRegexSession(input.rules, Date.now() + budgetMs);
  try {
    return await session.run(files);
  } finally {
    session.close();
  }
}

// ---- 命中位置的同一性（误报匹配） ----

/** 摘录规范化：去首尾空白、连续空白合为一个空格、截到 EXCERPT_MAX。 */
export function normalizeExcerpt(s: string): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, EXCERPT_MAX);
}

/**
 * 两处命中是否是"同一处"（同记忆前提下）：同文件，且规范化后的摘录相同；
 * 只有一方没有摘录（旧数据）时才退回按行号比较。行号只作辅助：代码挪了行仍是同一处，同一行号写出不同代码不是。
 */
export function sameSpot(a: { file: string; line: number; excerpt?: string | null }, b: { file: string; line: number; excerpt?: string | null }): boolean {
  if (a.file !== b.file) return false;
  const ea = normalizeExcerpt(a.excerpt ?? '');
  const eb = normalizeExcerpt(b.excerpt ?? '');
  if (ea && eb) return ea === eb;
  return a.line === b.line;
}
