import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import type { Id } from '@matriarch/shared/types';
import { audit, type Actor } from '../audit/log';

export interface Settings {
  executionMode: 'confirm' | 'direct';
  recall: { perInjectMax: number; perSessionMax: number; getMemoryPerSession: number; bodyMaxChars: number };
  ciFallback: Record<Id, { enabled: boolean; dailyLimit: number }>;
  captureDailyLimit: number;
  readLogRetentionDays: number;
  pollSeconds: number;
  aiPaused: boolean;
  aiLimits: { perRun: number; perDay: number };
}

export const DEFAULT_SETTINGS: Settings = {
  executionMode: 'confirm',
  recall: { perInjectMax: 3, perSessionMax: 12, getMemoryPerSession: 8, bodyMaxChars: 4000 },
  ciFallback: {},
  captureDailyLimit: 20,
  readLogRetentionDays: 90,
  pollSeconds: 30,
  aiPaused: false,
  aiLimits: { perRun: 50, perDay: 200 },
};

export const DEFAULT_CI_FALLBACK = { enabled: true, dailyLimit: 20 };

const pos = z.number().int().positive();
/** 可通过 PATCH /settings 修改的字段（aiPaused 只能走暂停接口）。 */
export const SettingsPatch = z
  .object({
    executionMode: z.enum(['confirm', 'direct']),
    recall: z.object({ perInjectMax: pos.max(20), perSessionMax: pos.max(100), getMemoryPerSession: pos.max(100), bodyMaxChars: pos.max(50000) }),
    ciFallback: z.record(z.object({ enabled: z.boolean(), dailyLimit: z.number().int().min(0) })),
    captureDailyLimit: z.number().int().min(0),
    readLogRetentionDays: pos,
    pollSeconds: pos.max(3600),
    aiLimits: z.object({ perRun: pos, perDay: pos }),
  })
  .partial()
  .strict();

export function getSettings(db: Database): Settings {
  const rows = db.query('select key, value from settings').all() as { key: string; value: string }[];
  const out: any = structuredClone(DEFAULT_SETTINGS);
  for (const r of rows) {
    if (r.key in out) out[r.key] = JSON.parse(r.value);
  }
  return out as Settings;
}

function put(db: Database, key: string, value: unknown): void {
  db.run('insert into settings(key, value) values (?, ?) on conflict(key) do update set value = excluded.value', [key, JSON.stringify(value)]);
}

export function patchSettings(db: Database, patch: z.infer<typeof SettingsPatch>, actor?: Actor, now = new Date()): Settings {
  const parsed = SettingsPatch.parse(patch);
  db.transaction(() => {
    for (const [k, v] of Object.entries(parsed)) put(db, k, v);
    if (actor) audit(db, { actor, action: 'settings', target: 'settings', before: null, after: parsed }, now);
  })();
  return getSettings(db);
}

export function setAiPaused(db: Database, paused: boolean, actor: Actor, now = new Date()): void {
  put(db, 'aiPaused', paused);
  audit(db, { actor, action: paused ? 'ai-pause' : 'ai-unpause', target: 'settings', before: null, after: { aiPaused: paused } }, now);
}

export function ciFallbackFor(db: Database, projectId: Id): { enabled: boolean; dailyLimit: number } {
  return getSettings(db).ciFallback[projectId] ?? DEFAULT_CI_FALLBACK;
}
