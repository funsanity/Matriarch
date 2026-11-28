import type { Database } from 'bun:sqlite';
import type { AiRole } from '@matriarch/shared/types';
import { notify } from '../notify/deliver';
import { getSettings, setAiRolePaused, type Settings } from '../settings/store';

/** 计算窗口起点：最近 windowDays 天，且不早于该角色上次被人类恢复的时间。 */
function windowStart(db: Database, role: AiRole, s: Settings, now: Date): string {
  const base = new Date(now.getTime() - s.spotCheck.windowDays * 86400_000).toISOString();
  const r = db.query("select max(at) at from audit_log where action = 'ai-role-unpaused' and target = ?").get(`ai-role:${role}`) as { at: string | null };
  return r.at && r.at > base ? r.at : base;
}

export function overturnRate(db: Database, role: AiRole, now: Date, s: Settings = getSettings(db)): { decided: number; overturned: number } {
  const since = windowStart(db, role, s, now);
  const r = db.query(
    `select count(*) decided, sum(case when status = 'overturned' then 1 else 0 end) overturned
     from spot_checks where role = ? and status in ('confirmed', 'overturned') and decided_at > ?`,
  ).get(role, since) as { decided: number; overturned: number | null };
  return { decided: r.decided, overturned: r.overturned ?? 0 };
}

/** 护栏：已处理抽查 ≥ minDecided 且推翻率 > pauseRate → 自动暂停该角色的自动执行权限并通知。返回是否处于暂停。 */
export function checkGuard(db: Database, role: AiRole, now: Date = new Date()): boolean {
  const s = getSettings(db);
  if (s.aiRolePaused[role]) return true;
  const { decided, overturned } = overturnRate(db, role, now, s);
  if (decided < s.spotCheck.minDecided || overturned / decided <= s.spotCheck.pauseRate) return false;
  setAiRolePaused(db, role, true, { kind: 'system-ai', role }, now);
  notify(db, 'ai-paused', { payload: { role, reason: 'spot-check', overturned, decided, rate: Math.round((overturned / decided) * 100) / 100 } }, now);
  return true;
}
