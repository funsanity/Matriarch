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

const WORKER_SOURCE = `
self.onmessage = (e) => {
  const { rules, files, deadline, maxLine, excerptMax } = e.data;
  const res = {};
  for (const r of rules) { try { res[r.id] = new RegExp(r.pattern, r.flags || ''); } catch {} }
  for (const f of files) {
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
  postMessage({ type: 'done' });
};`;

let workerUrl: string | null = null;

/**
 * 在 Worker 里逐行执行正则（只看每行前 RULE_LINE_MAX 个字符）。超过 budgetMs 时终止 Worker，
 * 返回已收到的命中、已查完的文件与 complete=false。任何异常都按未完成处理，不抛出。
 */
export function runRegexIsolated(input: { rules: RegexRule[]; files: RegexFile[] }, budgetMs: number): Promise<{ hits: RegexHit[]; done: string[]; complete: boolean }> {
  const hits: RegexHit[] = [];
  const done: string[] = [];
  const files = input.files.filter((f) => f.ruleIds.length > 0);
  if (input.rules.length === 0 || files.length === 0) return Promise.resolve({ hits, done, complete: true });
  if (budgetMs <= 0) return Promise.resolve({ hits, done, complete: false });
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      workerUrl ??= URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'application/javascript' }));
      worker = new Worker(workerUrl);
    } catch {
      resolve({ hits, done, complete: false });
      return;
    }
    let settled = false;
    const finish = (complete: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        worker.terminate();
      } catch {
        // 已退出
      }
      resolve({ hits, done, complete });
    };
    const timer = setTimeout(() => finish(false), budgetMs);
    worker.onmessage = (e: MessageEvent) => {
      const d = e.data as { type: string } & RegexHit;
      if (d.type === 'hit') hits.push({ id: d.id, file: d.file, line: d.line, excerpt: d.excerpt });
      else if (d.type === 'file') done.push(d.file);
      else finish(d.type === 'done');
    };
    worker.onerror = () => finish(false);
    // 按行切分在主线程用 splitLines（CRLF / CR / LF 都算一个换行），行号与员工端其他地方一致
    const payload = files.map((f) => ({ file: f.file, ruleIds: f.ruleIds, lines: splitLines(f.text) }));
    worker.postMessage({ rules: input.rules, files: payload, deadline: Date.now() + budgetMs, maxLine: RULE_LINE_MAX, excerptMax: EXCERPT_MAX });
  });
}
