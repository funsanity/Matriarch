import type { Database } from 'bun:sqlite';
import type { Id } from '@matriarch/shared/types';
import { getSettings } from '../settings/store';

export interface Stats {
  avoided: number;
  missed: number;
  created: number;
  netChange: number;
  topUseful: { id: Id; title: string; avoided: number }[];
  pendingEvents: number;
  aiPaused: boolean;
}

/** 价值统计：避坑、漏召回、新增与净变化、最有用记忆、待处理事件。 */
export function stats(db: Database, q: { projectId?: Id; since: string }): Stats {
  const p = q.projectId;
  const reportFilter = p ? 'and s.project_id = ?' : '';
  const args = (...xs: string[]) => (p ? [...xs, p] : xs);
  const avoidedRows = db.query(
    `select j.value id, count(*) n from session_reports s, json_each(s.verdict, '$.avoided') j where s.created_at >= ? ${reportFilter} group by j.value`,
  ).all(...args(q.since)) as { id: Id; n: number }[];
  const missed = (db.query(
    `select count(*) n from session_reports s, json_each(s.verdict, '$.missed') j where s.created_at >= ? ${reportFilter}`,
  ).get(...args(q.since)) as { n: number }).n;
  const memFilter = p ? 'and m.project_id = ?' : '';
  const created = (db.query(
    `select count(distinct a.target) n from audit_log a join memories m on m.id = a.target
     where a.at >= ? ${memFilter} and (a.action in ('approve', 'auto-activate') or (a.action = 'create' and json_extract(a.after, '$.status') = 'active'))`,
  ).get(...args(q.since)) as { n: number }).n;
  const removed = (db.query(
    `select count(*) n from audit_log a join memories m on m.id = a.target
     where a.at >= ? ${memFilter} and a.undone_at is null and json_extract(a.before, '$.status') = 'active'
       and json_extract(a.after, '$.status') in ('recycled', 'expired', 'merged')`,
  ).get(...args(q.since)) as { n: number }).n;
  const titles = new Map(
    avoidedRows.length
      ? (db.query(`select id, title from memories where id in (${avoidedRows.map(() => '?').join(',')})`).all(...avoidedRows.map((r) => r.id)) as { id: Id; title: string }[]).map((r) => [r.id, r.title])
      : [],
  );
  const topUseful = avoidedRows
    .filter((r) => titles.has(r.id))
    .sort((a, b) => b.n - a.n)
    .slice(0, 5)
    .map((r) => ({ id: r.id, title: titles.get(r.id)!, avoided: r.n }));
  const pendingEvents = (db.query(`select count(*) n from events where status = 'open' ${p ? 'and project_id = ?' : ''}`).get(...(p ? [p] : [])) as { n: number }).n;
  return {
    avoided: avoidedRows.reduce((n, r) => n + r.n, 0),
    missed,
    created,
    netChange: created - removed,
    topUseful,
    pendingEvents,
    aiPaused: getSettings(db).aiPaused,
  };
}
