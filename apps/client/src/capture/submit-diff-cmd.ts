import { parseArgs } from 'node:util';
import { Api, ApiError, ApiUnavailable, MODEL_CALL_TIMEOUT_MS } from '../api/client';
import { findUp } from '../config/binding';
import { collectDiff, scopeError } from './git';
import type { CaptureIo } from './capture-cmd';

/** CI：matriarch submit-diff --base <sha> --head <sha>；档案来自 MATRIARCH_TOKEN / MATRIARCH_SERVER / MATRIARCH_PROJECT。 */
export async function submitDiffCommand(args: string[], io: CaptureIo): Promise<number> {
  const { values } = parseArgs({ args, options: { base: { type: 'string' }, head: { type: 'string' } }, strict: false });
  const token = process.env.MATRIARCH_TOKEN;
  const server = process.env.MATRIARCH_SERVER;
  const project = process.env.MATRIARCH_PROJECT;
  if (!token || !server || !project) {
    io.err('需要环境变量 MATRIARCH_TOKEN、MATRIARCH_SERVER、MATRIARCH_PROJECT');
    return 2;
  }
  if (typeof values.base !== 'string' || typeof values.head !== 'string') {
    io.err('需要 --base 与 --head');
    return 2;
  }
  const scope = { kind: 'range' as const, from: values.base, to: values.head };
  const bad = scopeError(scope);
  if (bad) {
    io.err(bad);
    return 2;
  }
  const repoRoot = findUp(io.cwd, '.git') ?? io.cwd;
  const { diff, commits } = collectDiff(repoRoot, scope);
  if (!diff.trim()) {
    io.out('没有改动，跳过。');
    return 0;
  }
  const api = new Api({ server, token }, { timeoutMs: MODEL_CALL_TIMEOUT_MS });
  try {
    const { projects } = await api.get<{ projects: { id: string; code: string }[] }>('/projects');
    const p = projects.find((x) => x.code === project);
    if (!p) {
      io.err(`服务端没有项目「${project}」或令牌无权限`);
      return 1;
    }
    const r = await api.post<any>('/ci/submit-diff', { projectId: p.id, base: values.base, head: values.head, diff, commits });
    const msg: Record<string, string> = {
      'not-worth': `不值得记录：${r.reason ?? ''}`,
      returned: `审查未通过（${r.score} 分）：${r.comments}`,
      pending: `已提交，待批准（${r.memoryId}）`,
      active: `已生效（${r.memoryId}）`,
      queued: 'AI 处理已暂停，已排队',
    };
    io.out(r.skipped ? '已跳过（改动已被主动创建的记忆覆盖）' : msg[r.kind] ?? JSON.stringify(r));
    return 0;
  } catch (err) {
    if (err instanceof ApiError && (err.code === 'CI_DISABLED' || err.code === 'QUOTA_EXCEEDED')) {
      io.out(`已跳过：${err.message}`);
      return 0;
    }
    io.err(`提交失败：${err instanceof ApiUnavailable ? '服务端不可达' : err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
