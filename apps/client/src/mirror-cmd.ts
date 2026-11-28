import type { MirrorConfig, MirrorStatus } from '@matriarch/shared/types';
import { Api, ApiError, ApiUnavailable } from './api/client';
import type { CliIo } from './cli';
import { resolveBinding } from './config/binding';

const MODE: Record<MirrorConfig['mode'], string> = { off: '不使用', local: '服务端本地仓库', remote: '远程仓库' };

/** matriarch mirror status：只读查看本项目记忆 Git 镜像（设置只能在管理后台由人类管理员修改）。 */
export async function mirrorCommand(args: string[], io: CliIo): Promise<number> {
  if (args[0] !== 'status') {
    io.err('用法：matriarch mirror status（只读；镜像设置在管理后台「项目」页）');
    return 2;
  }
  const b = resolveBinding(io.cwd);
  if (!b) {
    io.err('当前目录未绑定项目');
    return 1;
  }
  const api = new Api(b.profile, { timeoutMs: 10_000 });
  try {
    const { RecallIndex } = await import('./local/recall-index');
    const { resolveProjectId } = await import('./local/sync');
    const index = RecallIndex.load(b.project);
    const projectId = await resolveProjectId(api, index);
    index.save();
    const { mirror, status } = await api.get<{ mirror: MirrorConfig; status: MirrorStatus }>(`/projects/${encodeURIComponent(projectId)}/mirror`);
    io.out(`项目：${b.project}\n镜像方式：${MODE[mirror.mode] ?? mirror.mode}`);
    if (mirror.mode === 'off') return 0;
    if (mirror.mode === 'remote') io.out(`远程地址：${mirror.url ?? '—'}`);
    io.out(`分支：${mirror.branch}`);
    io.out(`最近提交：${status.lastCommit ? status.lastCommit.slice(0, 7) : '尚无'}`);
    if (mirror.mode === 'remote') io.out(`最近推送：${status.lastPushAt ? status.lastPushAt.replace('T', ' ').slice(0, 16) : '尚无'}`);
    io.out(`待处理：${status.pending}`);
    if (status.lastError) io.out(`最近错误：${status.lastError}`);
    return 0;
  } catch (err) {
    const why = err instanceof ApiUnavailable ? `服务端不可达：${err.message}` : err instanceof ApiError ? `${err.code}：${err.message}` : (err as Error).message;
    io.err(`读取镜像状态失败：${why}`);
    return 1;
  }
}
