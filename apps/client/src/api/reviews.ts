import { formatRunSummary } from '@matriarch/shared/review-summary';
import type { ReviewRun, ReviewScope } from '@matriarch/shared/types';
import type { Api } from './client';

const POLL_MS = 1000;
const MAX_WAIT_MS = 30 * 60_000;

/** 估算 → 开始一次手动复审 → 轮询到结束。onEstimate 在开始前调用（返回 false 取消）。 */
export async function runReview(
  api: Api,
  scope: ReviewScope,
  onEstimate: (e: { count: number; modelCalls: number }) => boolean | Promise<boolean> = () => true,
): Promise<{ estimate: { count: number; modelCalls: number }; run: ReviewRun | null }> {
  const query: Record<string, string | undefined> = {
    project: scope.projectId,
    type: scope.typeId,
    healthBelow: scope.healthBelow === undefined ? undefined : String(scope.healthBelow),
    ids: scope.ids?.join(','),
  };
  const estimate = await api.get<{ count: number; modelCalls: number }>('/reviews/estimate', query);
  if (estimate.count === 0 || !(await onEstimate(estimate))) return { estimate, run: null };
  let { run } = await api.post<{ run: ReviewRun }>('/reviews', { scope });
  const started = Date.now();
  while (run.status === 'running' || run.status === 'queued') {
    if (Date.now() - started > MAX_WAIT_MS) break;
    await Bun.sleep(POLL_MS);
    run = (await api.get<{ run: ReviewRun }>(`/reviews/${encodeURIComponent(run.id)}`)).run;
  }
  return { estimate, run };
}

export function describeRun(run: ReviewRun | null): string {
  if (!run) return '没有需要复审的记忆。';
  if (run.status === 'failed') return `复审失败：${run.error ?? '未知错误'}${run.summary.reviewed ? `（已完成部分：${formatRunSummary(run.summary)}）` : ''}`;
  if (run.status !== 'done') return `复审仍在进行（${run.id}），稍后在后台复审中心查看结果。`;
  return formatRunSummary(run.summary);
}
