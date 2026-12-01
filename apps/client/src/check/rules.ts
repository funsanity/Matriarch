import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CheckRule, Id, RuleHit } from '@matriarch/shared/types';
import { EXCERPT_MAX, isText, normalizeExcerpt, openRegexSession, RULE_FILE_MAX_BYTES, ruleCovers, sameSpot, validateRule, type RegexBatchResult, type RegexFile, type RegexHit } from '@matriarch/shared/check-rule';
import { splitLines } from '@matriarch/shared/portable';
import { toRepoPath } from '@matriarch/shared/triggers';
import type { Binding } from '../config/binding';
import { homePath } from '../config/home';
import { readJson, safeName, writeJson } from '../local/fs';
import type { Api } from '../api/client';
import { enqueue, flushQueue } from '../local/queue';
import type { RecallIndex } from '../local/recall-index';
import { gitOut } from './git';

/** hook 里单次规则检查的预算（hook 总预算 1.2 秒不变）。 */
export const HOOK_RULE_BUDGET_MS = 300;
/** matriarch check（交互）单次检查总预算。 */
export const CHECK_BUDGET_MS = 2000;
/** matriarch check --ci 的默认总预算（可用 --budget 改）；CI 里宁可慢，不能没扫完就放行。 */
export const CI_CHECK_BUDGET_MS = 120_000;
/** 每批交给 Worker 的文本量：读一批、匹配一批，不把整个仓库先读进内存。 */
export const SCAN_BATCH_BYTES = 4 * 1024 * 1024;
/** 同一记忆 + 同一处（文件 + 摘录）24 小时内只上报一次。 */
export const REPORT_DEDUPE_MS = 24 * 3600_000;
const WALK_MAX_FILES = 50_000;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const GUARD_MAX = 5;

/** 一处命中位置（误报标记用）。 */
export interface Spot { file: string; line: number; excerpt: string }
export interface RuleSource {
  memoryId: Id;
  title: string;
  rule: CheckRule;
  /** 人类确认过的误报位置（rules export 写入；check 跳过同一处）。 */
  falsePositives?: Spot[];
}
export interface ScanHit extends RuleHit { title: string; message: string }
/** complete=false：没扫完（超出预算、列文件被截断等），没命中也不能说明没有已知问题。batches：交给 Worker 的批数。 */
export interface ScanResult { hits: ScanHit[]; complete: boolean; batches: number }

/** 规则文件：version 2 起每条规则可带 falsePositives（version 1 的文件照常可读）。 */
export interface RulesFile { version: 2; project: string; exportedAt: string; rules: RuleSource[] }

/** 本地召回索引里带检查规则的条目。 */
export function rulesFromIndex(index: RecallIndex): RuleSource[] {
  return index.entries().filter((e) => e.checkRule).map((e) => ({ memoryId: e.id, title: e.title, rule: e.checkRule! }));
}

/** 把人类确认的误报位置挂到对应规则上（没有的不加字段）。 */
export function withConfirmedFalsePositives(rules: RuleSource[], confirmed: (Spot & { memoryId: Id })[]): RuleSource[] {
  return rules.map((r) => {
    const fps = confirmed.filter((c) => c.memoryId === r.memoryId).map((c) => ({ file: c.file, line: c.line, excerpt: c.excerpt }));
    const merged = [...(r.falsePositives ?? [])];
    for (const f of fps) if (!merged.some((m) => sameSpot(m, f))) merged.push(f);
    return merged.length ? { ...r, falsePositives: merged } : r;
  });
}

/** 导出给 CI 用的规则文件内容（附人类确认的误报位置）。 */
export function exportRules(index: RecallIndex, confirmed: (Spot & { memoryId: Id })[] = []): RulesFile {
  return { version: 2, project: index.project, exportedAt: new Date().toISOString(), rules: withConfirmedFalsePositives(rulesFromIndex(index), confirmed) };
}

function spotsOf(x: unknown): Spot[] {
  if (!Array.isArray(x)) return [];
  return x
    .filter((s: any) => s && typeof s.file === 'string' && typeof s.line === 'number')
    .map((s: any) => ({ file: s.file, line: s.line, excerpt: typeof s.excerpt === 'string' ? s.excerpt : '' }));
}

/** 读取导出的规则文件；格式不对抛错。 */
export function loadRulesFile(file: string): RuleSource[] {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  if (!raw || !Array.isArray(raw.rules)) throw new Error('规则文件格式无效（缺少 rules）');
  return raw.rules.filter((r: any) => r && typeof r.memoryId === 'string' && r.rule).map((r: any) => {
    const fps = spotsOf(r.falsePositives);
    return { memoryId: r.memoryId, title: String(r.title ?? ''), rule: r.rule, ...(fps.length ? { falsePositives: fps } : {}) };
  });
}

/** 去掉规则上带的（人类确认的）误报位置的命中。 */
export function withoutRuleFalsePositives<T extends RuleHit>(hits: T[], rules: RuleSource[]): T[] {
  const byId = new Map(rules.map((r) => [r.memoryId, r.falsePositives ?? []]));
  return hits.filter((h) => !(byId.get(h.memoryId) ?? []).some((s) => sameSpot(s, h)));
}

/** 本地日志（超时、跳过等），不影响任何流程。 */
export function logRule(message: string): void {
  try {
    const file = homePath('logs', 'rules.log');
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // 写日志失败忽略
  }
}

/**
 * 仓库里的文件（仓库相对路径）：优先 git ls-files（遵守 .gitignore），否则遍历目录（跳过 .git、node_modules）。
 * 遍历因超时或文件数上限被截断 → complete=false。
 */
function repoFiles(repoRoot: string, deadline: number): { files: string[]; complete: boolean } {
  const listed = gitOut(repoRoot, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], Math.max(100, deadline - Date.now()), false);
  if (listed !== null) return { files: listed.split('\0').filter(Boolean), complete: true };
  const out: string[] = [];
  let complete = true;
  const walk = (rel: string) => {
    if (out.length >= WALK_MAX_FILES || Date.now() > deadline) {
      complete = false;
      return;
    }
    let entries;
    try {
      entries = readdirSync(join(repoRoot, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(p);
      } else if (e.isFile()) out.push(p);
    }
  };
  walk('');
  return { files: out, complete };
}

/** 读文本文件；超过 512 KB、二进制、读不到 → null。 */
function readText(abs: string): string | null {
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size > RULE_FILE_MAX_BYTES) return null;
    const buf = readFileSync(abs);
    return isText(buf) ? buf.toString('utf8') : null;
  } catch {
    return null;
  }
}

/**
 * 在仓库里跑检查规则：只看匹配规则 glob、≤ 512 KB 的文本文件；规则先重新校验，不合格的跳过。
 * 文件分批读取（每批约 batchBytes）交给同一个隔离 Worker 逐行匹配；Worker 匹配上一批时主线程读下一批。
 * 整个检查（含列文件、读文件）不超过 budgetMs，超时返回已得到的命中与 complete=false。
 * opts.files：只检查这些文件（仓库相对路径），否则检查整个仓库。
 */
export async function scanRules(repoRoot: string, rules: RuleSource[], opts: { files?: string[]; budgetMs: number; batchBytes?: number }): Promise<ScanResult> {
  const deadline = Date.now() + opts.budgetMs;
  const batchBytes = Math.max(1, opts.batchBytes ?? SCAN_BATCH_BYTES);
  const valid: (RuleSource & { key: string })[] = [];
  rules.forEach((r, i) => {
    const v = validateRule(r.rule);
    if (v.ok) valid.push({ ...r, rule: v.rule, key: String(i) });
  });
  if (valid.length === 0) return { hits: [], complete: true, batches: 0 };
  const listed = opts.files ? { files: opts.files, complete: true } : repoFiles(repoRoot, deadline);
  let complete = listed.complete;
  const session = openRegexSession(valid.map((r) => ({ id: r.key, pattern: r.rule.pattern, flags: r.rule.flags })), deadline);
  const raw: RegexHit[] = [];
  let batches = 0;
  let pending: Promise<RegexBatchResult> | null = null;
  let batch: RegexFile[] = [];
  let bytes = 0;
  const settle = async () => {
    if (!pending) return;
    const r = await pending;
    pending = null;
    raw.push(...r.hits);
    if (!r.complete) complete = false;
  };
  const ship = async () => {
    if (batch.length === 0) return;
    await settle();
    if (!complete) return;
    pending = session.run(batch);
    batches++;
    batch = [];
    bytes = 0;
  };
  try {
    for (const file of new Set(listed.files)) {
      if (!complete) break;
      if (Date.now() > deadline) {
        complete = false;
        break;
      }
      const ruleIds = valid.filter((r) => ruleCovers(r.rule, file)).map((r) => r.key);
      if (ruleIds.length === 0) continue;
      const text = readText(join(repoRoot, file));
      if (text === null) continue;
      batch.push({ file, text, ruleIds });
      bytes += text.length;
      if (bytes >= batchBytes) await ship();
    }
    if (complete) await ship();
    await settle();
  } finally {
    session.close();
  }
  const byKey = new Map(valid.map((r) => [r.key, r]));
  const hits = raw
    .map((h) => {
      const r = byKey.get(h.id)!;
      return { memoryId: r.memoryId, file: h.file, line: h.line, excerpt: h.excerpt, title: r.title, message: r.rule.message };
    })
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.memoryId.localeCompare(b.memoryId));
  return { hits, complete, batches };
}

// ---- 误报（本机）与上报去重 ----

/** 本机误报标记。confirmed：由人类标记（已确认）；否则是 Agent 的"待人确认"建议。 */
export interface FpMark extends Spot { memoryId: Id; confirmed?: boolean }
const fpFile = (project: string) => homePath('cache', safeName(project), 'rule-fp.json');
const reportsFile = (project: string) => homePath('cache', safeName(project), 'rule-reports.json');

function loadMarks(project: string): FpMark[] {
  const all = readJson<FpMark[]>(fpFile(project), []);
  return Array.isArray(all) ? all : [];
}

/** 本机记下一处误报（同一处已有时，人类标记把它升级为已确认）。 */
export function markLocalFalsePositive(project: string, hit: FpMark): void {
  const list = loadMarks(project);
  const same = list.find((m) => m.memoryId === hit.memoryId && sameSpot(m, hit));
  if (same) {
    if (hit.confirmed) same.confirmed = true;
    if (!same.excerpt && hit.excerpt) same.excerpt = hit.excerpt;
  } else list.push({ memoryId: hit.memoryId, file: hit.file, line: hit.line, excerpt: hit.excerpt, confirmed: !!hit.confirmed });
  writeJson(fpFile(project), list.slice(-1000));
}

/** 这处命中在本机的误报标记（没有返回 null）。同记忆、同一处（文件 + 规范化摘录；没有摘录时按行号）。 */
export function localFalsePositive(project: string, h: RuleHit): FpMark | null {
  return loadMarks(project).find((m) => m.memoryId === h.memoryId && sameSpot(m, h)) ?? null;
}

/**
 * 去掉本机标过误报的命中。confirmedOnly：只去掉人类确认的（check / CI 用）；
 * 否则 Agent 的建议也去掉（护栏用：Agent 标过的位置不再对它重复提示）。
 */
export function withoutFalsePositives<T extends RuleHit>(project: string, hits: T[], opts: { confirmedOnly?: boolean } = {}): T[] {
  const marks = loadMarks(project).filter((m) => !opts.confirmedOnly || m.confirmed);
  if (marks.length === 0) return hits;
  return hits.filter((h) => !marks.some((m) => m.memoryId === h.memoryId && sameSpot(m, h)));
}

/** 上报问题复现（入离线队列）：同一记忆 + 同一处（文件 + 摘录）24 小时内只报一次。返回入队条数。 */
export function reportHits(binding: Binding, hits: RuleHit[], now: Date = new Date()): number {
  const file = reportsFile(binding.project);
  const raw = readJson<Record<string, string>>(file, {});
  const seen: Record<string, string> = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const cutoff = now.getTime() - REPORT_DEDUPE_MS;
  for (const [k, at] of Object.entries(seen)) if (!(Date.parse(at) > cutoff)) delete seen[k];
  let n = 0;
  for (const h of hits) {
    const key = `${h.memoryId}|${h.file}|${normalizeExcerpt(h.excerpt) || h.line}`;
    if (seen[key]) continue;
    seen[key] = now.toISOString();
    enqueue('event', { type: 'pit-recurred', memoryId: h.memoryId, payload: { file: h.file, line: h.line, excerpt: h.excerpt } }, binding.profile.name);
    n++;
  }
  writeJson(file, seen);
  return n;
}

interface ServerHit { id: Id; file: string; line: number; excerpt: string; falsePositive: boolean }

/** 读出仓库里某文件某行的摘录（与扫描时的摘录一致）；读不到返回空串。 */
function excerptAt(repoRoot: string, file: string, line: number): string {
  try {
    const text = readFileSync(join(repoRoot, file), 'utf8');
    return (splitLines(text)[line - 1] ?? '').trim().slice(0, EXCERPT_MAX);
  } catch {
    return '';
  }
}

/**
 * 标记误报（MCP report_rule_false_positive 与本地网页共用）：先记在本机，再把待传的上报传上去，
 * 在服务端找到同一处的命中并标为误报。人类标记即确认（计入统计、CI 跳过）；Agent 标记只是待人确认的建议，
 * 本机只让护栏不再对这处重复提示，命中照常上报、CI 照常失败。
 * hitId 给出时只标这一条。服务端不可达时只记本机，返回 marked=0。
 */
export async function reportFalsePositive(api: Api, binding: Binding, x: { memoryId: Id; file: string; line: number; hitId?: Id; excerpt?: string }): Promise<{ marked: number; confirmed: boolean }> {
  const confirmed = binding.profile.kind === 'human';
  const excerpt = x.excerpt || excerptAt(binding.repoRoot, x.file, x.line);
  markLocalFalsePositive(binding.project, { memoryId: x.memoryId, file: x.file, line: x.line, excerpt, confirmed });
  await flushQueue(api, binding.profile.name).catch(() => undefined);
  const { hits } = await api.get<{ hits: ServerHit[] }>(`/memories/${encodeURIComponent(x.memoryId)}/rule-hits`);
  const spot = { file: x.file, line: x.line, excerpt };
  const targets = hits.filter((h) => !h.falsePositive && (x.hitId ? h.id === x.hitId : sameSpot(h, spot)));
  for (const h of targets) {
    await api.post(`/memories/${encodeURIComponent(x.memoryId)}/rule-hits/${encodeURIComponent(h.id)}/false-positive`);
    if (h.excerpt) markLocalFalsePositive(binding.project, { memoryId: x.memoryId, file: h.file, line: h.line, excerpt: h.excerpt, confirmed });
  }
  return { marked: targets.length, confirmed };
}

/** 护栏文本：每处一行。 */
export function formatGuard(hits: ScanHit[]): string {
  return hits
    .slice(0, GUARD_MAX)
    .map((h) => `[Matriarch] ⚠ ${h.file}:${h.line} 这段写法正是《${h.title}》里记录的问题：${h.message}（用 get_memory ${h.memoryId} 查看全文；若确认是误报可调用 report_rule_false_positive 标记，人类复核后生效）`)
    .join('\n');
}

/**
 * hook：对刚改过的文件跑规则（预算 300 毫秒），返回要注入的护栏文本。
 * 命中（人类确认的误报除外）照常上报 pit-recurred；本机标过误报的位置（含 Agent 的建议）不再提示；
 * 同一会话同一位置只提示一次（记在 hinted 里）；超时跳过并记本地日志。
 */
export async function ruleGuard(binding: Binding, index: RecallIndex, hinted: string[], absPaths: string[]): Promise<string> {
  const rules = rulesFromIndex(index);
  if (rules.length === 0) return '';
  const files = absPaths.map((p) => toRepoPath(p, binding.repoRoot)).filter((p): p is string => !!p);
  if (files.length === 0) return '';
  const r = await scanRules(binding.repoRoot, rules, { files, budgetMs: HOOK_RULE_BUDGET_MS });
  if (!r.complete) logRule(`hook 规则检查超时（${HOOK_RULE_BUDGET_MS} ms），已跳过：${files.join(', ')}`);
  const reportable = withoutFalsePositives(binding.project, r.hits, { confirmedOnly: true });
  if (reportable.length === 0) return '';
  reportHits(binding, reportable);
  const fresh = withoutFalsePositives(binding.project, reportable).filter((h) => {
    const key = `rule:${h.memoryId}:${h.file}:${h.line}`;
    if (hinted.includes(key)) return false;
    hinted.push(key);
    return true;
  });
  return formatGuard(fresh);
}
