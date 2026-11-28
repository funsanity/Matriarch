import type { Id, Notification, RecallEntry } from '@matriarch/shared/types';
import { Api } from '../api/client';
import type { Binding } from '../config/binding';
import { homePath } from '../config/home';
import { dropCached } from './cache';
import { readJson, writeJson } from './fs';
import { flushQueue } from './queue';
import { RecallIndex, type RecallBudget } from './recall-index';

export interface SearchHit {
  entry: RecallEntry;
  score: number;
  reason: string;
  favorite: boolean;
}

interface SyncResponse {
  notifications: Notification[];
  recall: { upserts: RecallEntry[]; removed: Id[] };
  cursor: string;
  pollSeconds: number;
  aiPaused: boolean;
  budget: RecallBudget;
}

const STALE_KINDS = new Set(['deleted', 'merged', 'expired', 'updated']);
const INBOX_MAX = 500;

export const inboxFile = () => homePath('inbox.json');

export interface InboxItem extends Notification {
  profile: string;
  project: string;
}

export function loadInbox(): InboxItem[] {
  const raw = readJson<InboxItem[]>(inboxFile(), []);
  return Array.isArray(raw) ? raw : [];
}

/** 从消息中心移除（只动本地文件）。 */
export function removeFromInbox(ids: string[]): void {
  const drop = new Set(ids);
  writeJson(inboxFile(), loadInbox().filter((n) => !drop.has(n.id)));
}

function appendInbox(items: InboxItem[]): void {
  if (items.length === 0) return;
  const all = [...loadInbox(), ...items];
  const seen = new Set<string>();
  const unique = all.filter((n) => (seen.has(n.id) ? false : (seen.add(n.id), true)));
  writeJson(inboxFile(), unique.slice(-INBOX_MAX));
}

/** 项目代码 → 服务端项目 ID（缓存在索引文件里）。 */
export async function resolveProjectId(api: Api, index: RecallIndex): Promise<Id> {
  if (index.projectId) return index.projectId;
  const { projects } = await api.get<{ projects: { id: Id; code: string }[] }>('/projects');
  const p = projects.find((x) => x.code === index.project);
  if (!p) throw new Error(`服务端没有项目「${index.project}」，或你没有该项目的权限`);
  index.projectId = p.id;
  return p.id;
}

/** 同步一次：先上传离线队列，再拉 /sync 更新索引、清理失效缓存、收进消息中心。 */
export async function syncOnce(binding: Binding, opts: { timeoutMs?: number } = {}): Promise<{ notifications: number; changed: number }> {
  const api = new Api(binding.profile, { timeoutMs: opts.timeoutMs ?? 5000 });
  const index = RecallIndex.load(binding.project);
  const projectId = await resolveProjectId(api, index);
  await flushQueue(api, binding.profile.name);
  const res = await api.get<SyncResponse>('/sync', { project: projectId, cursor: index.cursor || undefined });
  let changed = index.apply(res.recall);
  for (const n of res.notifications) {
    const memoryId = n.payload?.memoryId as Id | undefined;
    if (memoryId && STALE_KINDS.has(n.kind)) {
      dropCached(binding.project, memoryId);
      if (n.kind !== 'updated' && index.remove(memoryId)) changed++;
    }
  }
  index.cursor = res.cursor;
  index.budget = res.budget ?? index.budget;
  index.pollSeconds = res.pollSeconds;
  index.aiPaused = res.aiPaused;
  index.syncedAt = new Date().toISOString();
  try {
    const favs = await api.get<{ entries: RecallEntry[] }>('/favorites', { project: projectId, limit: 20 });
    index.favoriteIds = favs.entries.map((e) => e.id);
    index.apply({ upserts: favs.entries.filter((e) => !index.get(e.id)), removed: [] });
  } catch {
    // 收藏列表拉取失败不影响同步
  }
  index.save();
  appendInbox(res.notifications.map((n) => ({ ...n, profile: binding.profile.name, project: binding.project })));
  return { notifications: res.notifications.length, changed };
}

function terms(text: string): string[] {
  return text.toLowerCase().split(/\s+/).map((t) => t.trim()).filter(Boolean);
}

/** 离线检索：在本地索引上做子串匹配（中文 1–2 字也可），标题命中权重更高。 */
export function searchOffline(project: string, text: string, limit = 10): SearchHit[] {
  const ts = terms(text);
  if (ts.length === 0) return [];
  const hits: SearchHit[] = [];
  for (const e of RecallIndex.load(project).entries()) {
    const title = e.title.toLowerCase();
    const rest = [e.summary, ...e.triggers.keywords, ...e.triggers.errorSignatures, ...e.triggers.files].join('\n').toLowerCase();
    let score = 0;
    let first: string | null = null;
    for (const t of ts) {
      const w = title.includes(t) ? 1 : rest.includes(t) ? 0.6 : 0;
      if (w > 0 && !first) first = t;
      score += w;
    }
    if (score > 0) hits.push({ entry: e, score: (score / ts.length) * (1 + e.quality), reason: `离线·关键词：${first}`, favorite: false });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}
