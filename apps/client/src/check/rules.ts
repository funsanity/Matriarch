import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CheckRule, Id, RuleHit } from '@matriarch/shared/types';
import { isText, RULE_FILE_MAX_BYTES, ruleCovers, runRegexIsolated, validateRule, type RegexFile } from '@matriarch/shared/check-rule';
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
/** matriarch check 单次检查总预算。 */
export const CHECK_BUDGET_MS = 2000;
/** 同一记忆 + 文件 24 小时内只上报一次。 */
export const REPORT_DEDUPE_MS = 24 * 3600_000;
const WALK_MAX_FILES = 50_000;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const GUARD_MAX = 5;

export interface RuleSource { memoryId: Id; title: string; rule: CheckRule }
export interface ScanHit extends RuleHit { title: string; message: string }
export interface ScanResult { hits: ScanHit[]; complete: boolean }

export interface RulesFile { version: 1; project: string; exportedAt: string; rules: RuleSource[] }

/** 本地召回索引里带检查规则的条目。 */
export function rulesFromIndex(index: RecallIndex): RuleSource[] {
  return index.entries().filter((e) => e.checkRule).map((e) => ({ memoryId: e.id, title: e.title, rule: e.checkRule! }));
}

/** 导出给 CI 用的规则文件内容。 */
export function exportRules(index: RecallIndex): RulesFile {
  return { version: 1, project: index.project, exportedAt: new Date().toISOString(), rules: rulesFromIndex(index) };
}

/** 读取导出的规则文件；格式不对抛错。 */
export function loadRulesFile(file: string): RuleSource[] {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  if (!raw || !Array.isArray(raw.rules)) throw new Error('规则文件格式无效（缺少 rules）');
  return raw.rules.filter((r: any) => r && typeof r.memoryId === 'string' && r.rule).map((r: any) => ({ memoryId: r.memoryId, title: String(r.title ?? ''), rule: r.rule }));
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

/** 仓库里的文件（仓库相对路径）：优先 git ls-files（遵守 .gitignore），否则遍历目录（跳过 .git、node_modules）。 */
function repoFiles(repoRoot: string, deadline: number): string[] {
  const listed = gitOut(repoRoot, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], Math.max(100, deadline - Date.now()), false);
  if (listed !== null) return listed.split('\0').filter(Boolean);
  const out: string[] = [];
  const walk = (rel: string) => {
    if (out.length >= WALK_MAX_FILES || Date.now() > deadline) return;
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
  return out;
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
 * 在仓库里跑检查规则：只看匹配规则 glob、≤ 512 KB 的文本文件；规则先重新校验，不合格的跳过；
 * 正则在隔离的 Worker 里逐行执行，整个检查（含列文件、读文件）不超过 budgetMs，超时返回已得到的命中与 complete=false。
 * opts.files：只检查这些文件（仓库相对路径），否则检查整个仓库。
 */
export async function scanRules(repoRoot: string, rules: RuleSource[], opts: { files?: string[]; budgetMs: number }): Promise<ScanResult> {
  const deadline = Date.now() + opts.budgetMs;
  const valid: (RuleSource & { key: string })[] = [];
  rules.forEach((r, i) => {
    const v = validateRule(r.rule);
    if (v.ok) valid.push({ ...r, rule: v.rule, key: String(i) });
  });
  if (valid.length === 0) return { hits: [], complete: true };
  const candidates = opts.files ?? repoFiles(repoRoot, deadline);
  const files: RegexFile[] = [];
  let complete = true;
  for (const file of [...new Set(candidates)]) {
    if (Date.now() > deadline) {
      complete = false;
      break;
    }
    const ruleIds = valid.filter((r) => ruleCovers(r.rule, file)).map((r) => r.key);
    if (ruleIds.length === 0) continue;
    const text = readText(join(repoRoot, file));
    if (text !== null) files.push({ file, text, ruleIds });
  }
  const run = await runRegexIsolated({ rules: valid.map((r) => ({ id: r.key, pattern: r.rule.pattern, flags: r.rule.flags })), files }, deadline - Date.now());
  const byKey = new Map(valid.map((r) => [r.key, r]));
  const hits = run.hits
    .map((h) => {
      const r = byKey.get(h.id)!;
      return { memoryId: r.memoryId, file: h.file, line: h.line, excerpt: h.excerpt, title: r.title, message: r.rule.message };
    })
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.memoryId.localeCompare(b.memoryId));
  return { hits, complete: complete && run.complete };
}

// ---- 误报（本机）与上报去重 ----

interface FpMark { memoryId: Id; file: string; line: number; excerpt: string }
const fpFile = (project: string) => homePath('cache', safeName(project), 'rule-fp.json');
const reportsFile = (project: string) => homePath('cache', safeName(project), 'rule-reports.json');

/** 本机记下一处误报：之后的检查与护栏不再提示、不再上报这个位置。 */
export function markLocalFalsePositive(project: string, hit: FpMark): void {
  const all = readJson<FpMark[]>(fpFile(project), []);
  const list = Array.isArray(all) ? all : [];
  if (!list.some((m) => m.memoryId === hit.memoryId && m.file === hit.file && m.line === hit.line)) list.push({ memoryId: hit.memoryId, file: hit.file, line: hit.line, excerpt: hit.excerpt });
  writeJson(fpFile(project), list.slice(-1000));
}

/** 去掉本机标过误报的命中（同记忆、同文件，行号或摘录相同）。 */
export function withoutFalsePositives<T extends RuleHit>(project: string, hits: T[]): T[] {
  const marks = readJson<FpMark[]>(fpFile(project), []);
  if (!Array.isArray(marks) || marks.length === 0) return hits;
  return hits.filter((h) => !marks.some((m) => m.memoryId === h.memoryId && m.file === h.file && (m.line === h.line || (!!m.excerpt && m.excerpt === h.excerpt))));
}

/** 上报坑复发（入离线队列）：同一记忆 + 文件 24 小时内只报一次（每个文件报第一处）。返回入队条数。 */
export function reportHits(binding: Binding, hits: RuleHit[], now: Date = new Date()): number {
  const file = reportsFile(binding.project);
  const raw = readJson<Record<string, string>>(file, {});
  const seen: Record<string, string> = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const cutoff = now.getTime() - REPORT_DEDUPE_MS;
  for (const [k, at] of Object.entries(seen)) if (!(Date.parse(at) > cutoff)) delete seen[k];
  let n = 0;
  for (const h of hits) {
    const key = `${h.memoryId}|${h.file}`;
    if (seen[key]) continue;
    seen[key] = now.toISOString();
    enqueue('event', { type: 'pit-recurred', memoryId: h.memoryId, payload: { file: h.file, line: h.line, excerpt: h.excerpt } }, binding.profile.name);
    n++;
  }
  writeJson(file, seen);
  return n;
}

interface ServerHit { id: Id; file: string; line: number; excerpt: string; falsePositive: boolean }

/**
 * 标记误报（MCP report_rule_false_positive 与本地网页共用）：先记在本机（之后不再提示、不再上报这个位置），
 * 再把待传的上报传上去，在服务端找到同一位置的命中并标为误报（计入规则的误报统计）。
 * hitId 给出时只标这一条。服务端不可达时只记本机，返回 marked=0。
 */
export async function reportFalsePositive(api: Api, binding: Binding, x: { memoryId: Id; file: string; line: number; hitId?: Id; excerpt?: string }): Promise<{ marked: number }> {
  markLocalFalsePositive(binding.project, { memoryId: x.memoryId, file: x.file, line: x.line, excerpt: x.excerpt ?? '' });
  await flushQueue(api, binding.profile.name).catch(() => undefined);
  const { hits } = await api.get<{ hits: ServerHit[] }>(`/memories/${encodeURIComponent(x.memoryId)}/rule-hits`);
  const targets = hits.filter((h) => !h.falsePositive && (x.hitId ? h.id === x.hitId : h.file === x.file && h.line === x.line));
  for (const h of targets) {
    await api.post(`/memories/${encodeURIComponent(x.memoryId)}/rule-hits/${encodeURIComponent(h.id)}/false-positive`);
    if (h.excerpt) markLocalFalsePositive(binding.project, { memoryId: x.memoryId, file: h.file, line: h.line, excerpt: h.excerpt });
  }
  return { marked: targets.length };
}

/** 护栏文本：每处一行。 */
export function formatGuard(hits: ScanHit[]): string {
  return hits
    .slice(0, GUARD_MAX)
    .map((h) => `[Matriarch] ⚠ ${h.file}:${h.line} 这段写法正是《${h.title}》里的坑：${h.message}（用 get_memory ${h.memoryId} 查看全文；确属误报请调用 report_rule_false_positive）`)
    .join('\n');
}

/**
 * hook：对刚改过的文件跑规则（预算 300 毫秒），返回要注入的护栏文本。
 * 同一会话同一位置只提示一次（记在 hinted 里）；命中上报 pit-recurred；超时跳过并记本地日志。
 */
export async function ruleGuard(binding: Binding, index: RecallIndex, hinted: string[], absPaths: string[]): Promise<string> {
  const rules = rulesFromIndex(index);
  if (rules.length === 0) return '';
  const files = absPaths.map((p) => toRepoPath(p, binding.repoRoot)).filter((p): p is string => !!p);
  if (files.length === 0) return '';
  const r = await scanRules(binding.repoRoot, rules, { files, budgetMs: HOOK_RULE_BUDGET_MS });
  if (!r.complete) logRule(`hook 规则检查超时（${HOOK_RULE_BUDGET_MS} ms），已跳过：${files.join(', ')}`);
  const hits = withoutFalsePositives(binding.project, r.hits);
  if (hits.length === 0) return '';
  reportHits(binding, hits);
  const fresh = hits.filter((h) => {
    const key = `rule:${h.memoryId}:${h.file}:${h.line}`;
    if (hinted.includes(key)) return false;
    hinted.push(key);
    return true;
  });
  return formatGuard(fresh);
}
