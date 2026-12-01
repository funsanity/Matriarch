import type { RecallEntry, SearchTier } from '@matriarch/shared/types';
import { Api } from '../api/client';
import type { Binding } from '../config/binding';
import type { RecallIndex } from '../local/recall-index';
import type { RemoteHit } from './recall';

/** 远程请求的上限；实际超时 = min(此值, 剩余预算 − REMOTE_RESERVE_MS)。 */
export const REMOTE_MAX_MS = 600;
/** 给远程结果合并、写状态与输出留的余量。 */
export const REMOTE_RESERVE_MS = 150;
/** 发给服务端的提示词上限（字符，按码点计）；服务端同样截到此长度。 */
export const PROMPT_SEND_MAX_CHARS = 2000;

/** Hook 剩余预算下的远程超时（≤ 0 表示不请求）。 */
export const remoteTimeoutMs = (deadlineAt: number, now = Date.now()): number => Math.min(REMOTE_MAX_MS, deadlineAt - now - REMOTE_RESERVE_MS);

const isEntry = (e: any): e is RecallEntry =>
  !!e && typeof e === 'object' && typeof e.id === 'string' && typeof e.title === 'string' && !!e.triggers && Array.isArray(e.triggers.files);

/**
 * 服务端提示词语义检索（POST /recall/prompt）。提示词只放在请求体里，不进 URL；不写离线队列。
 * 任何错误、超时或坏数据都返回 []；timeoutMs ≤ 0 时不发请求。本地索引已有的条目用本地版本，没有的用返回的 entry 补上。
 * text 截到 PROMPT_SEND_MAX_CHARS 字再发；tier 为会话开始时记下的档位（新会话生效），旧服务端忽略该字段。
 */
export async function fetchPromptHits(binding: Binding, index: RecallIndex, text: string, timeoutMs: number, tier?: SearchTier): Promise<RemoteHit[]> {
  if (!(timeoutMs > 0) || !index.projectId || !text.trim()) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const api = new Api(binding.profile, { timeoutMs });
    // AbortSignal 之外再兜一层：响应体迟迟读不完也按时放弃
    const giveUp = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), timeoutMs)));
    const body = { project: index.projectId, text: [...text].slice(0, PROMPT_SEND_MAX_CHARS).join(''), ...(tier ? { tier } : {}) };
    const res = await Promise.race([api.post<{ hits?: unknown }>('/recall/prompt', body, { timeoutMs }), giveUp]);
    if (!res || !Array.isArray(res.hits)) return [];
    const out: RemoteHit[] = [];
    for (const h of res.hits as any[]) {
      if (!h || typeof h !== 'object' || !isEntry(h.entry) || typeof h.score !== 'number' || !Number.isFinite(h.score)) continue;
      out.push({
        entry: index.get(h.entry.id) ?? h.entry,
        score: h.score,
        ...(typeof h.similarity === 'number' && Number.isFinite(h.similarity) ? { similarity: h.similarity } : {}),
        reason: typeof h.reason === 'string' && h.reason ? h.reason : '语义相近',
        pushing: h.pushing === true,
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}
