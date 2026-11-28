import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { toRepoPath } from '@matriarch/shared/triggers';
import { Api } from '../api/client';
import type { CliIo } from '../cli';
import { bindingDirFor, resolveBinding, type Binding } from '../config/binding';
import { flushQueue } from '../local/queue';
import { RecallIndex } from '../local/recall-index';
import { syncOnce } from '../local/sync';
import { CHECK_BUDGET_MS, exportRules, loadRulesFile, logRule, reportHits, rulesFromIndex, scanRules, withoutFalsePositives, type RuleSource } from './rules';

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

/**
 * matriarch check [--ci] [--rules <文件>] [文件…]
 * 在仓库里跑检查规则（总预算 2 秒）。--rules 读取导出的规则文件，不需要登录（CI 离线可用）；
 * 否则用本地召回索引里的规则，命中上报 pit-recurred（同记忆 + 文件 24 小时去重）。
 * --ci：有命中退出码 1。输出每行 `文件:行 规则信息（记忆 id）`。
 */
export async function checkCommand(args: string[], io: CliIo): Promise<number> {
  const { o, pos } = parse(args, { ci: { type: 'boolean' }, rules: { type: 'string' } });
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
    repoRoot = binding.repoRoot;
  }
  if (rules.length === 0) {
    io.out('没有检查规则。');
    return 0;
  }
  const files = pos.length ? pos.map((p) => toRepoPath(resolve(io.cwd, p), repoRoot)).filter((p): p is string => !!p) : undefined;
  const r = await scanRules(repoRoot, rules, { files, budgetMs: CHECK_BUDGET_MS });
  const hits = binding ? withoutFalsePositives(binding.project, r.hits) : r.hits;
  for (const h of hits) io.out(`${h.file}:${h.line} ${h.message}（记忆 ${h.memoryId}）`);
  if (!r.complete) {
    io.err(`检查超出时间预算（${CHECK_BUDGET_MS} ms），部分文件未检查`);
    logRule(`matriarch check 超时（${CHECK_BUDGET_MS} ms），结果不完整`);
  }
  if (hits.length === 0) io.out('未发现已知的坑。');
  else if (!o.ci) io.out(`共 ${hits.length} 处命中。确属误报可在本地网页（matriarch ui）的"规则命中"里标记。`);
  if (binding && !fromFile && hits.length) {
    reportHits(binding, hits);
    try {
      await flushQueue(new Api(binding.profile, { timeoutMs: 5000 }), binding.profile.name);
    } catch {
      // 上传失败留在队列里，下次同步再传
    }
  }
  return o.ci && hits.length ? 1 : 0;
}

/** matriarch rules export [--out <文件>]：导出本项目的检查规则（默认 .matriarch/rules.json），供 CI 使用。 */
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
  const data = exportRules(RecallIndex.load(binding.project));
  const out = typeof o.out === 'string' ? resolve(io.cwd, o.out) : join(binding.repoRoot, '.matriarch', 'rules.json');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(data, null, 2)}\n`);
  const rel = relative(binding.repoRoot, out);
  io.out(`已导出 ${data.rules.length} 条检查规则到 ${out}\nCI 中运行：matriarch check --ci --rules ${rel.startsWith('..') ? out : rel}`);
  return 0;
}
