import type { Database } from 'bun:sqlite';
import type { AiRole, Id, SpotCheck } from '@matriarch/shared/types';
import { onAudit, type AuditEntry } from '../audit/log';
import { json, newId } from '../db';
import { getSettings, type Settings, type SpotAction } from '../settings/store';
import { likesTotal } from '../social/counts';

const SAMPLED = new Set<SpotAction>(['review-pass', 'auto-activate', 'update', 'expire', 'merge', 'delete', 'promote', 'relearn']);

/** 审计记录涉及的记忆（成组操作：目标 + 来源）。 */
export function memoryIdsOf(entry: Pick<AuditEntry, 'target' | 'before' | 'after'>): Id[] {
  const after = (entry.after ?? {}) as { items?: { id: Id }[]; target?: { id: Id }; created?: Id };
  const ids = [entry.target, after.target?.id, after.created, ...(after.items ?? []).map((i) => i.id)].filter((x): x is Id => !!x);
  return [...new Set(ids)];
}

function favorites(db: Database, id: Id): number {
  return (db.query('select count(*) n from favorites where memory_id = ?').get(id) as { n: number }).n;
}

/** AI 拿不准的决定必抽：分数离门槛很近；几方类型判断不一致；复审结论反复；热门记忆被删除或合并。 */
export function mustReason(db: Database, entry: AuditEntry, s: Settings = getSettings(db)): string | null {
  const c = s.spotCheck;
  const after = (entry.after ?? {}) as { score?: number; threshold?: number; types?: Record<string, string | null | undefined>; items?: { id: Id }[] };
  const reasons: string[] = [];
  if (entry.action === 'review-pass') {
    if (typeof after.score === 'number' && typeof after.threshold === 'number' && after.score - after.threshold <= c.nearThreshold) {
      reasons.push(`分数离门槛很近（${after.score} / ${after.threshold}）`);
    }
    const types = new Set(Object.values(after.types ?? {}).filter(Boolean));
    if (types.size > 1) reasons.push(`几方对类型的判断不一致（${[...types].join(' / ')}）`);
  }
  for (const id of memoryIdsOf(entry)) {
    const r = db.query('select review_flips, title from memories where id = ?').get(id) as { review_flips: number; title: string } | null;
    if (r && r.review_flips >= c.flips) { reasons.push(`《${r.title}》多次复审结论反复`); break; }
  }
  if (entry.action === 'delete' || entry.action === 'merge') {
    const affected = entry.action === 'delete' ? [entry.target] : (after.items ?? []).map((i) => i.id);
    const hot = affected.filter((id) => likesTotal(db, id) >= c.popular || favorites(db, id) >= c.popular);
    if (hot.length) reasons.push(`热门记忆被${entry.action === 'delete' ? '删除' : '合并'}（点赞或收藏 ≥ ${c.popular}）`);
  }
  return reasons.length ? reasons.join('；') : null;
}

export function spotFromRow(r: any): SpotCheck & { note: string | null } {
  return {
    id: r.id, auditId: r.audit_id, role: r.role, action: r.action, memoryIds: json.parse(r.memory_ids, []), reason: r.reason, must: r.must ?? null,
    before: json.parse(r.before, null), after: json.parse(r.after, null), status: r.status, createdAt: r.created_at,
    decidedBy: r.decided_by ?? null, decidedAt: r.decided_at ?? null, note: r.note ?? null,
  };
}

/** 对 AI 的决定按比例抽样（必抽项一定进入）。返回新建的抽查卡片或 null。 */
export function maybeSample(db: Database, entry: AuditEntry, ctx: { random: () => number; settings?: Settings }): SpotCheck | null {
  if (entry.actor.kind !== 'system-ai') return null;
  const action = entry.action as SpotAction;
  if (!SAMPLED.has(action)) return null;
  const role = entry.actor.role as AiRole;
  if (role !== 'reviewer' && role !== 'type-policy' && role !== 'curator') return null;
  if (action === 'expire' && role === 'type-policy') return null; // 到期自动过期不是 AI 判断
  const s = ctx.settings ?? getSettings(db);
  const must = mustReason(db, entry, s);
  if (!must && !(ctx.random() < (s.spotCheck.rates[action] ?? 0))) return null;
  const id = newId();
  const reason = String((entry.after as { comments?: string } | null)?.comments ?? '');
  db.run(
    `insert into spot_checks(id, audit_id, role, action, memory_ids, reason, must, before, after, status, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?) on conflict(audit_id) do nothing`,
    [id, entry.id, role, action, JSON.stringify(memoryIdsOf(entry)), reason, must, json.str(entry.before), json.str(entry.after), entry.at],
  );
  return spotFromRow(db.query('select * from spot_checks where id = ?').get(id));
}

const wired = new WeakSet<Database>();
export function wireSpotChecks(db: Database, random: () => number): void {
  if (wired.has(db)) return;
  wired.add(db);
  onAudit(db, (e) => { maybeSample(db, e, { random }); });
}
