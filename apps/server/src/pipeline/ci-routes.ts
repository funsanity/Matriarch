import type { Hono } from 'hono';
import { z } from 'zod';
import { partyOf } from '@matriarch/shared/permissions';
import { coverage, hunkHashes } from '@matriarch/shared/fingerprint';
import type { Id, Member } from '@matriarch/shared/types';
import type { AppDeps, AppEnv } from '../app';
import { assertCan, requireAuth } from '../auth/middleware';
import { getProject } from '../catalog/projects';
import { httpError } from '../http/errors';
import { getMember } from '../members/repo';
import { memberByGitEmail } from '../members/service';
import { bumpDaily, dailyCount } from '../settings/ai-guard';
import { ciFallbackFor } from '../settings/store';
import { runCapture } from './queue';
import { knownHunks } from './route';

export const SKIP_COVERAGE = 0.7;

const SubmitBody = z.object({
  projectId: z.string().min(1),
  base: z.string().max(100),
  head: z.string().max(100),
  diff: z.string(),
  commits: z.array(z.object({ sha: z.string(), authorEmail: z.string(), message: z.string(), changedLines: z.number().int().min(0) })).max(1000),
});

/** 提交邮箱可自行填写：只有管理员或管理员负责的 Agent（如 CI 机器人）提交时才按邮箱/维护者归属。 */
function trustedCiCaller(deps: AppDeps, caller: Member): boolean {
  if (caller.isAdmin) return true;
  if (caller.kind !== 'agent' || !caller.ownerId) return false;
  const owner = getMember(deps.db, caller.ownerId);
  return !!owner && owner.isAdmin && !owner.disabled;
}

/** 作者 = 改动行数最多的提交作者邮箱对应成员；匹配不到 → 项目第一个（人类）维护者；再不行 → 调用方的责任方。不受信任的调用方 → 调用方自己。 */
export function ciAuthor(deps: AppDeps, projectId: Id, commits: z.infer<typeof SubmitBody>['commits'], caller: Member): Member {
  if (!trustedCiCaller(deps, caller)) return caller;
  const byEmail = new Map<string, number>();
  for (const c of commits) {
    const e = c.authorEmail.trim().toLowerCase();
    byEmail.set(e, (byEmail.get(e) ?? 0) + c.changedLines);
  }
  for (const [email] of [...byEmail].sort((a, b) => b[1] - a[1])) {
    const m = memberByGitEmail(deps.db, email);
    if (m) return m;
  }
  const row = deps.db.query(
    "select m.id from project_roles pr join members m on m.id = pr.member_id where pr.project_id = ? and pr.role = 'maintainer' and m.kind = 'human' and m.disabled = 0 order by m.created_at limit 1",
  ).get(projectId) as { id: Id } | null;
  return (row && getMember(deps.db, row.id)) || getMember(deps.db, partyOf(caller)) || caller;
}

export function registerCiRoutes(app: Hono<AppEnv>): void {
  app.post('/api/v1/ci/submit-diff', requireAuth, async (c) => {
    const deps = c.get('deps');
    const me = c.get('member');
    const body = SubmitBody.parse(await c.req.json());
    if (!getProject(deps.db, body.projectId)) httpError(404, 'NOT_FOUND');
    assertCan(c, me, 'memory.create', body.projectId);
    const cfg = ciFallbackFor(deps.db, body.projectId);
    if (!cfg.enabled) httpError(422, 'CI_DISABLED', '该项目未开启 CI 兜底');
    if (coverage(hunkHashes(body.diff), knownHunks(deps, body.projectId)) >= SKIP_COVERAGE) return c.json({ skipped: true });
    const scope = `ci:${body.projectId}`;
    if (dailyCount(deps.db, scope, deps.now()) >= cfg.dailyLimit) httpError(429, 'QUOTA_EXCEEDED', `今日 CI 兜底已达上限（${cfg.dailyLimit}）`);
    bumpDaily(deps.db, scope, deps.now());
    const author = ciAuthor(deps, body.projectId, body.commits, me);
    return c.json(await runCapture(deps, author, {
      projectId: body.projectId,
      source: { kind: 'ci', ref: body.head },
      tool: null,
      diff: body.diff,
      commitMessages: body.commits.map((x) => x.message),
    }));
  });
}
