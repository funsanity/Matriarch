import { monotonicFactory } from 'ulid';
import type { Id, RecallKind, SearchTier } from '@matriarch/shared/types';
import { Api, ApiError, ApiUnavailable } from '../api/client';
import type { Binding } from '../config/binding';
import { enqueue } from '../local/queue';
import { RecallIndex } from '../local/recall-index';

const ulid = monotonicFactory();

export interface SessionOptions {
  sessionKey?: string;
  tool?: string;
  timeoutMs?: number;
  /** 测试用：覆盖会话开始时的检索档位 */
  tier?: SearchTier;
}

/** 一个 MCP 进程 = 一个会话：会话标识、全文读取额度、读取记录。 */
export class McpSession {
  readonly sessionKey: string;
  readonly tool: string;
  readonly api: Api;
  getCount = 0;
  projectId: Id | null;

  constructor(readonly binding: Binding, opts: SessionOptions = {}) {
    this.sessionKey = opts.sessionKey ?? ulid();
    this.tool = opts.tool ?? process.env.MATRIARCH_TOOL ?? 'mcp';
    this.api = new Api(binding.profile, { timeoutMs: opts.timeoutMs ?? 5000 });
    this.projectId = this.index().projectId;
  }

  index(): RecallIndex {
    return RecallIndex.load(this.binding.project);
  }

  /** 读取记录先进离线队列，由同步循环上传（调用本身不等网络）。 */
  logRead(kind: 'search' | 'get' | 'feedback' | 'favorites' | 'inject', data: { query?: string; memoryIds: Id[]; reason?: string; recallKind?: RecallKind; quota?: { used: number; max: number } }): void {
    try {
      enqueue('reads', {
        projectId: this.projectId ?? undefined,
        entries: [{ sessionKey: this.sessionKey, tool: this.tool, at: new Date().toISOString(), kind, ...data, memoryIds: data.memoryIds.slice(0, 100) }],
      }, this.binding.profile.name);
    } catch {
      // 记录失败不影响工具结果
    }
  }
}

export function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

export function fail(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}

export function explain(err: unknown): string {
  if (err instanceof ApiUnavailable) return '服务端不可用（离线），请稍后再试。';
  if (err instanceof ApiError) {
    const map: Record<string, string> = {
      FORBIDDEN: '没有权限。',
      HUMAN_ONLY: '该操作只能由人类执行。',
      SAME_PARTY: '不能处理自己（或自己的 Agent）提交的记忆。',
      AI_PAUSED: 'AI 自动操作已被管理员暂停。',
      NOT_FOUND: '找不到该对象。',
      QUOTA_EXCEEDED: '今日本项目创建次数已达上限。',
      MODEL_NOT_CONFIGURED: '服务端未配置模型，请联系管理员。',
      MODEL_OUTPUT: '模型输出异常，请稍后再试。',
      VERIFICATION_REQUIRED: '验证结果不能为空。',
    };
    return `${map[err.code] ?? err.message}（${err.code}）`;
  }
  return err instanceof Error ? err.message : String(err);
}
