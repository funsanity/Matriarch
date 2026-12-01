import type { Id, RecallEntry, SearchTier } from '@matriarch/shared/types';
import { homePath } from '../config/home';
import { readJson, safeName, writeJson } from './fs';

export interface RecallBudget {
  perInjectMax: number;
  perSessionMax: number;
  getMemoryPerSession: number;
  bodyMaxChars: number;
  /** 「可能相关」每次最多条数（旧服务端缺省为 3）。 */
  maybeMax: number;
}

export const DEFAULT_BUDGET: RecallBudget = { perInjectMax: 3, perSessionMax: 12, getMemoryPerSession: 8, bodyMaxChars: 4000, maybeMax: 3 };

interface IndexFile {
  projectId?: Id;
  cursor?: string;
  entries?: RecallEntry[];
  budget?: RecallBudget;
  pollSeconds?: number;
  aiPaused?: boolean;
  syncedAt?: string;
  favoriteIds?: Id[];
  favoritePushUntil?: Record<Id, string | null>;
  promptSemantic?: boolean;
  tier?: SearchTier;
}

function isEntry(e: any): e is RecallEntry {
  return e && typeof e.id === 'string' && typeof e.title === 'string' && e.triggers && Array.isArray(e.triggers.files);
}

/** 本地召回索引（只含摘要与触发条件）：cache/<project>/recall.json。 */
export class RecallIndex {
  projectId: Id | null;
  cursor: string;
  budget: RecallBudget;
  pollSeconds: number;
  aiPaused: boolean;
  syncedAt: string | null;
  /** 本人（Agent 含负责人）的收藏，用于会话开始与提示词召回。 */
  favoriteIds: Id[];
  /** 推送截止时间（ISO）；null = 长期；缺失按长期处理。 */
  favoritePushUntil: Record<Id, string | null>;
  /** 服务端是否开启提示词语义召回（旧服务端没有，为 false）。 */
  promptSemantic: boolean;
  /** 本人的有效检索档位（旧服务端没有，为 'off'）。 */
  tier: SearchTier;
  private readonly map: Map<Id, RecallEntry>;

  private constructor(readonly project: string, f: IndexFile) {
    const entries = Array.isArray(f.entries) ? f.entries.filter(isEntry) : [];
    this.map = new Map(entries.map((e) => [e.id, e]));
    this.projectId = typeof f.projectId === 'string' ? f.projectId : null;
    this.cursor = typeof f.cursor === 'string' && Array.isArray(f.entries) ? f.cursor : '';
    this.budget = { ...DEFAULT_BUDGET, ...(f.budget && typeof f.budget === 'object' ? f.budget : {}) };
    this.pollSeconds = typeof f.pollSeconds === 'number' ? f.pollSeconds : 30;
    this.aiPaused = f.aiPaused === true;
    this.syncedAt = typeof f.syncedAt === 'string' ? f.syncedAt : null;
    this.favoriteIds = Array.isArray(f.favoriteIds) ? f.favoriteIds.filter((x) => typeof x === 'string') : [];
    this.favoritePushUntil = {};
    if (f.favoritePushUntil && typeof f.favoritePushUntil === 'object') {
      for (const [k, v] of Object.entries(f.favoritePushUntil)) if (v === null || typeof v === 'string') this.favoritePushUntil[k] = v;
    }
    this.promptSemantic = f.promptSemantic === true;
    this.tier = f.tier === 'split' || f.tier === 'agent' ? f.tier : 'off';
  }

  /** 仍在推送期的收藏（本地按 favoritePushUntil 过滤已过期的，不必等下次同步）。 */
  pushingFavoriteIds(now: Date = new Date()): Id[] {
    return this.favoriteIds.filter((id) => {
      const until = this.favoritePushUntil[id];
      if (until === null || until === undefined) return true;
      const t = Date.parse(until);
      return Number.isNaN(t) || t > now.getTime();
    });
  }

  static file(project: string): string {
    return homePath('cache', safeName(project), 'recall.json');
  }

  /** 文件不存在或损坏时返回空索引（cursor 为空，下次同步全量拉取）。 */
  static load(project: string): RecallIndex {
    const raw = readJson<IndexFile | null>(RecallIndex.file(project), null);
    return new RecallIndex(project, raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {});
  }

  entries(): RecallEntry[] {
    return [...this.map.values()];
  }

  get(id: Id): RecallEntry | undefined {
    return this.map.get(id);
  }

  /** 应用增量，返回变化条数。 */
  apply(delta: { upserts: RecallEntry[]; removed: Id[] }): number {
    let changed = 0;
    for (const e of delta.upserts) {
      if (!isEntry(e)) continue;
      this.map.set(e.id, e);
      changed++;
    }
    for (const id of delta.removed) if (this.map.delete(id)) changed++;
    return changed;
  }

  remove(id: Id): boolean {
    return this.map.delete(id);
  }

  save(): void {
    writeJson(RecallIndex.file(this.project), {
      projectId: this.projectId ?? undefined,
      cursor: this.cursor,
      entries: this.entries(),
      budget: this.budget,
      pollSeconds: this.pollSeconds,
      aiPaused: this.aiPaused,
      syncedAt: this.syncedAt ?? undefined,
      favoriteIds: this.favoriteIds,
      favoritePushUntil: this.favoritePushUntil,
      promptSemantic: this.promptSemantic,
      tier: this.tier,
    } satisfies IndexFile);
  }
}
