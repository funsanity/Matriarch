import type { ProposalKind, ReviewRunSummary } from './types';

export const PROPOSAL_KIND_LABEL: Record<ProposalKind, string> = {
  merge: '合并', delete: '删除', update: '更新', expire: '过期', promote: '升级为标准', relearn: '漏召回改写',
};

/** 一次复审运行的中文汇总：审查了多少条、各类建议各多少、净减少多少条。 */
export function formatRunSummary(s: ReviewRunSummary): string {
  const kinds = (Object.keys(PROPOSAL_KIND_LABEL) as ProposalKind[])
    .filter((k) => (s.suggestions[k] ?? 0) > 0)
    .map((k) => `${PROPOSAL_KIND_LABEL[k]} ${s.suggestions[k]}`);
  const pending = s.potentialReduction - s.netReduction;
  return [
    `审查 ${s.reviewed} 条`,
    `建议：${kinds.length ? kinds.join('、') : '无'}`,
    `已执行 ${s.applied} 条`,
    `净减少 ${s.netReduction} 条${pending > 0 ? `（待确认的建议全部执行后还可减少 ${pending} 条）` : ''}`,
    ...(s.dropped ? [`丢弃无效建议 ${s.dropped} 条`] : []),
    `模型调用 ${s.modelCalls} 次`,
  ].join('；');
}
