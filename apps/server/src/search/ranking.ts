import type { Database } from 'bun:sqlite';
import type { Memory, RecallEntry } from '@matriarch/shared/types';
import { getType } from '../catalog/types';
import { feedbackCounts, likesTotal } from '../social/counts';

/** 质量加成，∈ [0, 0.5]；健康分（有时）在 ±0.1 内调整。 */
export function qualityBonus(stats: { likes: number; useful: number; wrong: number; avoided: number; health?: number | null }): number {
  const health = typeof stats.health === 'number' ? 0.1 * ((stats.health - 50) / 50) : 0;
  const raw = 0.05 * Math.log(1 + stats.likes) + 0.05 * Math.log(1 + stats.useful) + 0.08 * Math.log(1 + stats.avoided) - 0.1 * stats.wrong + health;
  return Math.max(0, Math.min(0.5, raw));
}

/** 层次系数：团队标准 1.2，有问题线 1.1，其他 1.0。 */
export function layerFactor(db: Database, m: Pick<Memory, 'typeId' | 'threadId'>): number {
  if (getType(db, m.typeId)?.name === '团队标准') return 1.2;
  if (m.threadId) return 1.1;
  return 1.0;
}

export function toRecallEntry(db: Database, m: Memory, avoided: number): RecallEntry {
  const likes = likesTotal(db, m.id);
  const fb = feedbackCounts(db, m.id);
  return {
    id: m.id,
    projectId: m.projectId,
    version: m.version,
    title: m.title,
    summary: m.summary,
    typeId: m.typeId,
    triggers: m.triggers,
    appliesTo: m.appliesTo,
    checkRule: m.checkRule ?? null,
    likes,
    quality: qualityBonus({ likes, useful: fb.useful, wrong: fb.wrong, avoided, health: m.health }),
  };
}
