import type { Id, Member } from '@matriarch/shared/types';
import type { AppDeps } from '../app';
import { httpError } from '../http/errors';
import { bumpDaily, dailyCount } from '../settings/ai-guard';
import { getSettings } from '../settings/store';

const scope = (memberId: Id, projectId: Id) => `capture:${memberId}:${projectId}`;

/** 本人本项目当日已用的创建次数（/drafts 与 /capture 共用）。 */
export function captureQuota(deps: AppDeps, member: Member, projectId: Id): { used: number; limit: number } {
  return { used: dailyCount(deps.db, scope(member.id, projectId), deps.now()), limit: getSettings(deps.db).captureDailyLimit };
}

/** 未超限则计数 +1，超限 429 QUOTA_EXCEEDED。 */
export function takeCaptureQuota(deps: AppDeps, member: Member, projectId: Id): void {
  const q = captureQuota(deps, member, projectId);
  if (q.used >= q.limit) httpError(429, 'QUOTA_EXCEEDED', `今日本项目创建次数已达上限（${q.limit}）`);
  bumpDaily(deps.db, scope(member.id, projectId), deps.now());
}
