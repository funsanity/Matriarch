import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { toRepoPath } from '@matriarch/shared/triggers';
import { Api } from '../api/client';
import type { CliIo } from '../cli';
import { bindingDirFor, resolveBinding, type Binding } from '../config/binding';
import { flushQueue } from '../local/queue';
import { RecallIndex } from '../local/recall-index';
import { resolveProjectId, syncOnce } from '../local/sync';
import { CHECK_BUDGET_MS, CI_CHECK_BUDGET_MS, exportRules, loadRulesFile, localFalsePositive, logRule, reportHits, rulesFromIndex, scanRules, withConfirmedFalsePositives, withoutFalsePositives, withoutRuleFalsePositives, type RuleSource, type Spot } from './rules';

const SYNC_TIMEOUT_MS = 3000;

function parse(args: string[], spec: Record<string, { type: 'string' | 'boolean' }>) {
  const r = parseArgs({ args, options: spec, allowPositionals: true, strict: false });
  return { o: r.values as Record<string, string | boolean | undefined>, pos: r.positionals };
}

/** 尽量先同步一次索引（离线时用本地索引）。 */
async function trySync(b: Binding): Promise<void> {
  try {
    await syncOnce(b, { timeoutMs: SYNC_TIMEOUT_MS });
  } catch {
    // 离线：使用本地索引
  }
}

/** --ci 扫描没扫完（超出预算等）时的退出码；与"有命中"（1）、用法 / 规则文件错误（2）区分。 */
export const CHECK_EXIT_INCOMPLETE = 3;

/** 服务端里人类确认过的误报位置（按记忆）。 */
async function fetchConfirmed(b: Binding, timeoutMs: number): Promise<(Spot & { memoryId: string })[]> {
  const api = new Api(b.profile, { timeoutMs });
  const index = RecallIndex.load(b.project);
  const projectId = await resolveProjectId(api, index);
  const { items } = await api.get<{ items: (Spot & { memoryId: string })[] }>('/rule-false-positives', { project: projectId });
  return items;
}

/**
 * matriarch check [--ci] [--rules <文件>] [--budget <毫秒>] [文件…]
 * 在仓库里跑检查规则（交互默认预算 2 秒，--ci 默认 120 秒，--budget 指定）。--rules 读取导出的规则文件，不需要登录（CI 离线可用），
 * 规则文件里带的人类确认误报位置会被跳过；否则用本地召回索引里的规则与服务端已确认的误报，命中上报 pit-recurred。
 * --ci 退出码：0 扫完且没有命中；1 有命中；2 用法 / 规则文件错误；3 没扫完（超出预算）且没有命中。
 * 没扫完时绝不说"未发现已知的坑"。输出每行 `文件:行 规则信息（记忆 id）`。
 */
export async function checkCommand(args: string[], io: CliIo): Promise<number> {
  const { o, pos } = parse(args, { ci: { type: 'boolean' }, rules: { type: 'string' }, budget: { type: 'string' } });
  let budgetMs = o.ci ? CI_CHECK_BUDGET_MS : CHECK_BUDGET_MS;
  if (o.budget !== undefined) {
    const n = typeof o.budget === 'string' && /^\d+$/.test(o.budget.trim()) ? Number(o.budget) : NaN;
    if (!(n > 0)) {
      io.err('--budget 需要正整数（毫秒）');
      return 2;
    }
    budgetMs = n;
  }
  const binding = resolveBinding(io.cwd);
  let rules: RuleSource[];
  let repoRoot: string;
  const fromFile = typeof o.rules === 'string';
  if (fromFile) {
    try {
      rules = loadRulesFile(resolve(io.cwd, o.rules as string));
    } catch (err) {
      io.err(`读取规则文件失败：${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
    repoRoot = binding?.repoRoot ?? bindingDirFor(io.cwd);
  } else {
    if (!binding) {
      io.err('当前目录未绑定项目；离线检查请用 matriarch check --rules <规则文件>（由 matriarch rules export 导出）');
      return 2;
    }
    await trySync(binding);
    rules = rulesFromIndex(RecallIndex.load(binding.project));
    if (rules.length) {
      try {
        rules = withConfirmedFalsePositives(rules, await fetchConfirmed(binding, SYNC_TIMEOUT_MS));
      } catch {
        // 离线：只用本机记下的已确认误报
      }
    }
    repoRoot = binding.repoRoot;
  }
  if (rules.length === 0) {
    io.out('没有检查规则。');
    return 0;
  }
  const files = pos.length ? pos.map((p) => toRepoPath(resolve(io.cwd, p), repoRoot)).filter((p): p is string => !!p) : undefined;
  const r = await scanRules(repoRoot, rules, { files, budgetMs });
  let hits = withoutRuleFalsePositives(r.hits, rules);
  if (binding) hits = withoutFalsePositives(binding.project, hits, { confirmedOnly: true });
  for (const h of hits) {
    const suggested = binding && !fromFile ? localFalsePositive(binding.project, h) : null;
    io.out(`${h.file}:${h.line} ${h.message}（记忆 ${h.memoryId}）${suggested ? '（Agent 认为误报，待人确认）' : ''}`);
  }
  if (!r.complete) {
    io.err(`检查未完成：超出时间预算（${budgetMs} ms），部分文件未检查，结果不能说明没有已知的坑。可用 --budget <毫秒> 加大预算。`);
    logRule(`matriarch check 未完成（预算 ${budgetMs} ms），结果不完整`);
  }
  if (hits.length === 0) {
    if (r.complete) io.out('未发现已知的坑。');
  } else if (!o.ci) io.out(`共 ${hits.length} 处命中。确属误报可在本地网页（matriarch ui）的"规则命中"里标记（人类标记即确认）。`);
  if (binding && !fromFile && hits.length) {
    reportHits(binding, hits);
    try {
      await flushQueue(new Api(binding.profile, { timeoutMs: 5000 }), binding.profile.name);
    } catch {
      // 上传失败留在队列里，下次同步再传
    }
  }
  if (!o.ci) return 0;
  if (hits.length) return 1;
  return r.complete ? 0 : CHECK_EXIT_INCOMPLETE;
}

/** matriarch rules export [--out <文件>]：导出本项目的检查规则（默认 .matriarch/rules.json）与人类确认的误报位置，供 CI 使用。 */
export async function rulesCommand(args: string[], io: CliIo): Promise<number> {
  const { o, pos } = parse(args, { out: { type: 'string' } });
  if (pos[0] !== 'export') {
    io.err('用法：matriarch rules export [--out .matriarch/rules.json]');
    return 2;
  }
  const binding = resolveBinding(io.cwd);
  if (!binding) {
    io.err('当前目录未绑定项目');
    return 1;
  }
  await trySync(binding);
  let confirmed: (Spot & { memoryId: string })[] = [];
  try {
    confirmed = await fetchConfirmed(binding, SYNC_TIMEOUT_MS);
  } catch (err) {
    io.err(`未能从服务端取得已确认的误报（${err instanceof Error ? err.message : String(err)}），导出的规则文件不含误报位置`);
  }
  const data = exportRules(RecallIndex.load(binding.project), confirmed);
  const out = typeof o.out === 'string' ? resolve(io.cwd, o.out) : join(binding.repoRoot, '.matriarch', 'rules.json');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(data, null, 2)}\n`);
  const rel = relative(binding.repoRoot, out);
  const fps = data.rules.reduce((n, r) => n + (r.falsePositives?.length ?? 0), 0);
  io.out(`已导出 ${data.rules.length} 条检查规则${fps ? `（含 ${fps} 处已确认的误报）` : ''}到 ${out}\nCI 中运行：matriarch check --ci --rules ${rel.startsWith('..') ? out : rel}（退出码：1 有命中，3 未扫完）`);
  return 0;
}
