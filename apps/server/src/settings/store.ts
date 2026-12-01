import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import type { AiRole, Id, SearchTier } from '@matriarch/shared/types';
import { audit, type Actor } from '../audit/log';

export interface Settings {
  executionMode: 'confirm' | 'direct';
  recall: { perInjectMax: number; perSessionMax: number; getMemoryPerSession: number; bodyMaxChars: number; maybeMax: number };
  retrieval: { promptSemantic: boolean; rerank: boolean; defaultTierCap: SearchTier };
  ciFallback: Record<Id, { enabled: boolean; dailyLimit: number }>;
  captureDailyLimit: number;
  readLogRetentionDays: number;
  /** 回收站里的记忆超过这么多天自动彻底删除；0 表示不自动删除 */
  recycleRetentionDays: number;
  pollSeconds: number;
  aiPaused: boolean;
  aiLimits: { perRun: number; perDay: number };
  health: {
    weights: { review: number; usage: number; evidence: number; freshness: number };
    deleteBelow: number;
    reviewBelow: number;
    readHalfLifeDays: number;
    staleDays: number;
  };
  reviewSchedule: { enabled: boolean; hour: number; dailyQuota: number; projectIds: Id[] };
  spotCheck: {
    rates: Record<SpotAction, number>;
    nearThreshold: number;
    popular: number;
    flips: number;
    pauseRate: number;
    minDecided: number;
    windowDays: number;
  };
  /** 抽查护栏自动暂停的 AI 角色；只能经 /ai/roles/:role/unpause 由人类恢复 */
  aiRolePaused: Record<AiRole, boolean>;
  brief: { enabled: boolean; weekday: number; hour: number };
  /** 三期：通知提示方式（WebSocket 断开时客户端自动回到轮询） */
  realtime: 'poll' | 'websocket';
  /** 三期：检查规则误报 ≥ fpMin 且误报率 > fpRate 时健康分证据项扣分 */
  rules: { fpMin: number; fpRate: number };
}

export type SpotAction = 'review-pass' | 'auto-activate' | 'update' | 'expire' | 'merge' | 'delete' | 'promote' | 'relearn';

export const DEFAULT_SETTINGS: Settings = {
  executionMode: 'confirm',
  recall: { perInjectMax: 3, perSessionMax: 12, getMemoryPerSession: 8, bodyMaxChars: 4000, maybeMax: 3 },
  retrieval: { promptSemantic: true, rerank: false, defaultTierCap: 'off' },
  ciFallback: {},
  captureDailyLimit: 20,
  readLogRetentionDays: 90,
  recycleRetentionDays: 15,
  pollSeconds: 30,
  aiPaused: false,
  aiLimits: { perRun: 50, perDay: 200 },
  health: {
    weights: { review: 0.4, usage: 0.3, evidence: 0.15, freshness: 0.15 },
    deleteBelow: 30,
    reviewBelow: 60,
    readHalfLifeDays: 30,
    staleDays: 180,
  },
  reviewSchedule: { enabled: false, hour: 3, dailyQuota: 30, projectIds: [] },
  spotCheck: {
    rates: { 'review-pass': 0.1, 'auto-activate': 0.1, update: 0.2, expire: 0.2, merge: 0.3, delete: 0.5, promote: 0.5, relearn: 1 },
    nearThreshold: 3,
    popular: 3,
    flips: 2,
    pauseRate: 0.3,
    minDecided: 5,
    windowDays: 30,
  },
  aiRolePaused: { reviewer: false, 'type-policy': false, curator: false },
  brief: { enabled: true, weekday: 1, hour: 9 },
  realtime: 'poll',
  rules: { fpMin: 3, fpRate: 0.5 },
};

export const DEFAULT_CI_FALLBACK = { enabled: true, dailyLimit: 20 };

const pos = z.number().int().positive();
const ratio = z.number().min(0).max(1);
const score = z.number().int().min(0).max(100);
/** 可通过 PATCH /settings 修改的字段（aiPaused、aiRolePaused 只能走暂停/恢复接口）。嵌套对象可只给部分字段，与现值深合并。 */
export const SettingsPatch = z
  .object({
    executionMode: z.enum(['confirm', 'direct']),
    recall: z.object({ perInjectMax: pos.max(20), perSessionMax: pos.max(100), getMemoryPerSession: pos.max(100), bodyMaxChars: pos.max(50000), maybeMax: z.number().int().min(0).max(5) }).partial().strict(),
    retrieval: z.object({ promptSemantic: z.boolean(), rerank: z.boolean(), defaultTierCap: z.enum(['off', 'split', 'agent']) }).partial().strict(),
    ciFallback: z.record(z.object({ enabled: z.boolean(), dailyLimit: z.number().int().min(0) })),
    captureDailyLimit: z.number().int().min(0),
    readLogRetentionDays: pos,
    recycleRetentionDays: z.number().int().min(0).max(3650),
    pollSeconds: pos.min(5).max(3600),
    aiLimits: z.object({ perRun: pos, perDay: pos }).partial().strict(),
    health: z
      .object({
        weights: z.object({ review: ratio, usage: ratio, evidence: ratio, freshness: ratio }).partial().strict(),
        deleteBelow: score,
        reviewBelow: score,
        readHalfLifeDays: pos.max(3650),
        staleDays: pos.max(3650),
      })
      .partial()
      .strict(),
    reviewSchedule: z
      .object({ enabled: z.boolean(), hour: z.number().int().min(0).max(23), dailyQuota: z.number().int().min(0).max(10000), projectIds: z.array(z.string()) })
      .partial()
      .strict(),
    spotCheck: z
      .object({
        rates: z
          .object({ 'review-pass': ratio, 'auto-activate': ratio, update: ratio, expire: ratio, merge: ratio, delete: ratio, promote: ratio, relearn: ratio })
          .partial()
          .strict(),
        nearThreshold: z.number().int().min(0).max(100),
        popular: pos,
        flips: pos,
        pauseRate: ratio,
        minDecided: pos,
        windowDays: pos.max(3650),
      })
      .partial()
      .strict(),
    brief: z.object({ enabled: z.boolean(), weekday: z.number().int().min(0).max(6), hour: z.number().int().min(0).max(23) }).partial().strict(),
    realtime: z.enum(['poll', 'websocket']),
    rules: z.object({ fpMin: pos, fpRate: ratio }).partial().strict(),
  })
  .partial()
  .strict();

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** 普通对象深合并（数组整体替换）。 */
export function deepMerge<T>(base: T, patch: unknown): T {
  if (!isObj(base) || !isObj(patch)) return (patch === undefined ? base : patch) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) out[k] = k in out && isObj(out[k]) && isObj(v) ? deepMerge(out[k], v) : v;
  return out as T;
}

export function getSettings(db: Database): Settings {
  const rows = db.query('select key, value from settings').all() as { key: string; value: string }[];
  const out: any = structuredClone(DEFAULT_SETTINGS);
  for (const r of rows) {
    // ciFallback 是按项目的映射，整体保存；其余嵌套设置与默认值深合并（新版本加的字段自动有默认值）
    if (r.key in out) out[r.key] = r.key === 'ciFallback' ? JSON.parse(r.value) : deepMerge(out[r.key], JSON.parse(r.value));
  }
  return out as Settings;
}

function put(db: Database, key: string, value: unknown): void {
  db.run('insert into settings(key, value) values (?, ?) on conflict(key) do update set value = excluded.value', [key, JSON.stringify(value)]);
}

export function patchSettings(db: Database, patch: z.infer<typeof SettingsPatch>, actor?: Actor, now = new Date()): Settings {
  const parsed = SettingsPatch.parse(patch);
  db.transaction(() => {
    const current = getSettings(db) as any;
    for (const [k, v] of Object.entries(parsed)) put(db, k, k === 'ciFallback' ? v : deepMerge(current[k], v));
    if (actor) audit(db, { actor, action: 'settings', target: 'settings', before: null, after: parsed }, now);
  })();
  return getSettings(db);
}

export function setAiPaused(db: Database, paused: boolean, actor: Actor, now = new Date()): void {
  put(db, 'aiPaused', paused);
  audit(db, { actor, action: paused ? 'ai-pause' : 'ai-unpause', target: 'settings', before: null, after: { aiPaused: paused } }, now);
}

/** 抽查护栏：暂停 / 恢复某个 AI 角色的自动执行权限。 */
export function setAiRolePaused(db: Database, role: AiRole, paused: boolean, actor: Actor, now = new Date()): void {
  const cur = getSettings(db).aiRolePaused;
  put(db, 'aiRolePaused', { ...cur, [role]: paused });
  audit(db, { actor, action: paused ? 'ai-role-paused' : 'ai-role-unpaused', target: `ai-role:${role}`, before: { paused: cur[role] }, after: { paused } }, now);
}

export function ciFallbackFor(db: Database, projectId: Id): { enabled: boolean; dailyLimit: number } {
  return getSettings(db).ciFallback[projectId] ?? DEFAULT_CI_FALLBACK;
}
