import type { Database } from 'bun:sqlite';
import type { Settings } from '../settings/store';
import { getMember } from '../members/repo';
import { minTier, TIER_ORDER, type Id, type Member, type SearchTier } from '@matriarch/shared/types';

export interface TierInfo {
  cap: SearchTier;
  /** 显示用的已选档位：已按上限截断（存储的档位可能高于后来降低的上限）。 */
  tier: SearchTier;
  effective: SearchTier;
  followsOwner: boolean;
}

function ownerOf(db: Database, member: Member): Member | null {
  if (member.kind !== 'agent' || !member.ownerId) return null;
  return getMember(db, member.ownerId);
}

export function tierInfo(db: Database, member: Member, settings: Settings): TierInfo {
  const owner = ownerOf(db, member);
  if (!owner) {
    const cap = member.searchTierCap ?? settings.retrieval.defaultTierCap;
    const tier = member.searchTier ?? 'off';
    return { cap, tier: minTier(tier, cap), effective: minTier(tier, cap), followsOwner: false };
  }
  const ownerCap = owner.searchTierCap ?? settings.retrieval.defaultTierCap;
  const cap = member.searchTierCap ?? ownerCap;
  const tier = member.searchTier ?? owner.searchTier ?? 'off';
  return { cap, tier: minTier(tier, cap), effective: minTier(tier, cap), followsOwner: member.searchTier === null };
}

/** 设置上限（null = 跟随默认/负责人）；同时把超过新上限的已选档位写回为上限（档位 null 的 Agent 无需写回）。 */
export function setTierCap(db: Database, memberId: Id, cap: SearchTier | null): void {
  db.transaction(() => {
    db.run('update members set search_tier_cap = ? where id = ?', [cap, memberId]);
    if (cap === null) return;
    const r = db.query('select search_tier from members where id = ?').get(memberId) as any;
    if (r?.search_tier && TIER_ORDER[r.search_tier as SearchTier] > TIER_ORDER[cap]) db.run('update members set search_tier = ? where id = ?', [cap, memberId]);
  })();
}

export function setTier(db: Database, memberId: Id, tier: SearchTier | null): void {
  db.run('update members set search_tier = ? where id = ?', [tier, memberId]);
}
