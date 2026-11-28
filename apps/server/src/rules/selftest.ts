import type { CheckRule } from '@matriarch/shared/types';
import { ruleCovers, runRegexIsolated } from '@matriarch/shared/check-rule';
import { splitLines } from '@matriarch/shared/portable';
import { validateRule } from './validate';

export const SELFTEST_BUDGET_MS = 1000;

const strip = (p: string) => p.trim().replace(/^[ab]\//, '');

/** 从 unified diff 中取出规则文件范围内被删除（踩坑写法）与新增（修复后）的行。 */
export function diffLines(rule: Pick<CheckRule, 'files'>, diff: string): { removed: string[]; added: string[] } {
  const removed: string[] = [];
  const added: string[] = [];
  let paths: string[] = [];
  let inHunk = false;
  for (const line of splitLines(diff)) {
    const head = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (head) {
      paths = [head[1]!, head[2]!];
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith('--- ') || line.startsWith('+++ ')) {
        const p = line.slice(4).trim();
        if (p !== '/dev/null') paths = [...new Set([...paths, strip(p)])];
      }
      continue;
    }
    if (!paths.some((p) => ruleCovers(rule, p))) continue;
    if (line.startsWith('-')) removed.push(line.slice(1));
    else if (line.startsWith('+')) added.push(line.slice(1));
  }
  return { removed, added };
}

/**
 * 规则自检：对采集时的 diff，规则必须命中被删除的行（踩坑写法），且不命中修复后新增的行。
 * 正则在隔离的 Worker 里执行，超过预算视为不通过（可能是灾难性回溯写法）。
 */
export async function selfTestRule(rule: CheckRule, diff: string, opts: { budgetMs?: number } = {}): Promise<{ ok: boolean; reason: string }> {
  const { removed, added } = diffLines(rule, diff);
  if (removed.length === 0) return { ok: false, reason: '规则的文件范围内，diff 没有被删除的行（踩坑写法），无法自检' };
  const { hits, complete } = await runRegexIsolated({
    rules: [{ id: 'rule', pattern: rule.pattern, flags: rule.flags }],
    files: [{ file: '-', text: removed.join('\n'), ruleIds: ['rule'] }, { file: '+', text: added.join('\n'), ruleIds: ['rule'] }],
  }, opts.budgetMs ?? SELFTEST_BUDGET_MS);
  if (!complete) return { ok: false, reason: '规则执行超时（可能存在灾难性回溯）' };
  if (!hits.some((h) => h.file === '-')) return { ok: false, reason: '规则没有命中 diff 中被删除的行（踩坑写法）' };
  if (hits.some((h) => h.file === '+')) return { ok: false, reason: '规则也命中了修复后新增的行，会误报' };
  return { ok: true, reason: '' };
}

/** 校验 + 自检：返回保留的规则，或丢弃原因（没有规则时两者皆 null）。 */
export async function gateRule(raw: unknown, diff: string): Promise<{ rule: CheckRule | null; dropped: string | null }> {
  if (raw === null || raw === undefined) return { rule: null, dropped: null };
  const v = validateRule(raw);
  if (!v.ok) return { rule: null, dropped: v.reason };
  const t = await selfTestRule(v.rule, diff);
  return t.ok ? { rule: v.rule, dropped: null } : { rule: null, dropped: `自检未通过：${t.reason}` };
}
