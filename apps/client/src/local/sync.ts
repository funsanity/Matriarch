import type { Id, Notification, RecallEntry, SearchTier } from '@matriarch/shared/types';
import { Api } from '../api/client';
import { detectUpgrades } from '../check/deps';
import type { Binding } from '../config/binding';
import { homePath } from '../config/home';
import { dropCached } from './cache';
import { readJson, writeJson } from './fs';
import { flushQueue } from './queue';
import { DEFAULT_BUDGET, RecallIndex, type RecallBudget } from './recall-index';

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
  /** 三期：服务端提示方式（旧服务端没有，视为轮询）。 */
  realtime?: 'poll' | 'websocket';
  /** 旧服务端没有。 */
  retrieval?: { promptSemantic?: boolean; tier?: SearchTier };
}

const STALE_KINDS = new Set(['deleted', 'merged', 'expired', 'updated']);
const INBOX_MAX = 500;

/** 通知指向的失效条目：promoted 的 memoryId 是新标准，失效的是来源 fromId。 */
function staleMemoryId(n: Notification): Id | null {
  const p = (n.payload ?? {}) as Record<string, unknown>;
  const id = n.kind === 'promoted' ? p.fromId : STALE_KINDS.has(n.kind) ? p.memoryId : null;
  return typeof id === 'string' && id ? id : null;
}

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
export async function syncOnce(binding: Binding, opts: { timeoutMs?: number } = {}): Promise<{ notifications: number; changed: number; ids: string[]; realtime: 'poll' | 'websocket' }> {
  const api = new Api(binding.profile, { timeoutMs: opts.timeoutMs ?? 5000 });
  const index = RecallIndex.load(binding.project);
  const projectId = await resolveProjectId(api, index);
  await flushQueue(api, binding.profile.name);
  const res = await api.get<SyncResponse>('/sync', { project: projectId, cursor: index.cursor || undefined });
  let changed = index.apply(res.recall);
  // 本次增量里仍生效的条目以增量为准（例如合并 / 升级已被撤销），不因旧通知移除
  const live = new Set(res.recall.upserts.map((e) => e.id));
  for (const n of res.notifications) {
    const stale = staleMemoryId(n);
    if (!stale) continue;
    dropCached(binding.project, stale);
    if (n.kind !== 'updated' && !live.has(stale) && index.remove(stale)) changed++;
  }
  index.cursor = res.cursor;
  // 旧服务端的 budget 没有新字段（如 maybeMax）：与默认值合并，内存里也不留 undefined
  index.budget = res.budget ? { ...DEFAULT_BUDGET, ...res.budget } : index.budget;
  index.pollSeconds = res.pollSeconds;
  index.aiPaused = res.aiPaused;
  index.promptSemantic = res.retrieval?.promptSemantic === true;
  index.tier = res.retrieval?.tier === 'split' || res.retrieval?.tier === 'agent' ? res.retrieval.tier : 'off';
  index.syncedAt = new Date().toISOString();
  try {
    const favs = await api.get<{ entries: (RecallEntry & { pushUntil?: string | null; pushing?: boolean })[] }>('/favorites', { project: projectId, pushing: 1, limit: 20 });
    // 旧服务端忽略 pushing 且不返回 pushing / pushUntil：按推送中、长期处理
    const pushing = favs.entries.filter((e) => e.pushing !== false);
    index.favoriteIds = pushing.map((e) => e.id);
    index.favoritePushUntil = Object.fromEntries(pushing.map((e) => [e.id, e.pushUntil ?? null]));
    index.apply({ upserts: favs.entries.filter((e) => !index.get(e.id)), removed: [] });
  } catch {
    // 收藏列表拉取失败不影响同步
  }
  index.save();
  appendInbox(res.notifications.map((n) => ({ ...n, profile: binding.profile.name, project: binding.project })));
  try {
    // 依赖升级检测：绑定旧版本的记忆上报版本不符（服务端触发复审），并立即上传
    if (detectUpgrades(binding, index).reported.length) await flushQueue(api, binding.profile.name);
  } catch {
    // 检测或上传失败不影响同步；未上传的留在队列里下次再传
  }
  return { notifications: res.notifications.length, changed, ids: res.notifications.map((n) => n.id), realtime: res.realtime ?? 'poll' };
}

function terms(text: string): string[] {
  return text.toLowerCase().split(/\s+/).map((t) => t.trim()).filter(Boolean);
}

const STOP = new Set('the and for with this that from into please fix bug bugs issue error test tests code file files make add update change help can you how what why when where there here should would could need want look looks some any all not but are was were have has had just also then than our your its'.split(' '));
const ASCII = /^[\x00-\x7f]+$/;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const trimPunct = (t: string) => t.replace(/^[^\p{L}\p{N}_]+|[^\p{L}\p{N}_]+$/gu, '');

/** 提示词召回用的严格匹配：英文词 ≥3 字符、不是常用词、按词边界匹配；中文 ≥2 字按子串匹配。 */
export function strictTerm(t: string): ((hay: string) => boolean) | null {
  const w = trimPunct(t);
  if (ASCII.test(w)) {
    if (w.length < 3 || STOP.has(w)) return null;
    const re = new RegExp(`(^|[^a-z0-9_])${escapeRe(w)}($|[^a-z0-9_])`);
    return (hay) => re.test(hay);
  }
  return w.length >= 2 ? (hay) => hay.includes(w) : null;
}

/** 离线检索：在本地索引上做子串匹配（中文 1–2 字也可），标题命中权重更高。strict 用于自动召回，避免常用词误命中。 */
export function searchOffline(project: string, text: string, limit = 10, opts: { strict?: boolean } = {}): SearchHit[] {
  return searchEntries(RecallIndex.load(project).entries(), text, limit, opts);
}

/** 同 searchOffline，但在给定条目上检索（Hook 已加载索引时用，免得再读一次磁盘）。 */
export function searchEntries(entries: RecallEntry[], text: string, limit = 10, opts: { strict?: boolean } = {}): SearchHit[] {
  const ts: { t: string; m: (hay: string) => boolean }[] = [];
  for (const t of terms(text)) {
    const m = opts.strict ? strictTerm(t) : (hay: string) => hay.includes(t);
    if (m) ts.push({ t: opts.strict ? trimPunct(t) : t, m });
  }
  if (ts.length === 0) return [];
  const hits: SearchHit[] = [];
  for (const e of entries) {
    const title = e.title.toLowerCase();
    const rest = [e.summary, ...e.triggers.keywords, ...e.triggers.errorSignatures, ...e.triggers.files].join('\n').toLowerCase();
    let score = 0;
    let first: string | null = null;
    for (const { t, m } of ts) {
      const w = m(title) ? 1 : m(rest) ? 0.6 : 0;
      if (w > 0 && !first) first = t;
      score += w;
    }
    if (score > 0) hits.push({ entry: e, score: (score / ts.length) * (1 + e.quality), reason: `离线·关键词：${first}`, favorite: false });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}
