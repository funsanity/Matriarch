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
  /** 情境召回注入次数（被提醒次数）。 */
  reminded: number;
}

/** 价值统计：复用、漏召回、新增与净变化、最有用记忆、待处理事件。 */
export function stats(db: Database, q: { projectId?: Id; since: string; until?: string; memberIds?: Id[] }): Stats {
  const p = q.projectId;
  const who = q.memberIds?.length ? q.memberIds : null;
  const whoSql = (col: string) => (who ? `and ${col} in (${who.map(() => '?').join(',')})` : '');
  const reportFilter = `${p ? 'and s.project_id = ?' : ''} ${whoSql('s.member_id')}`;
  const range = (col: string) => `${col} >= ?${q.until ? ` and ${col} < ?` : ''}`;
  const args = (...xs: string[]) => [...xs, ...(q.until ? [q.until] : []), ...(p ? [p] : []), ...(who ?? [])];
  const avoidedRows = db.query(
    `select j.value id, count(*) n from session_reports s, json_each(s.verdict, '$.avoided') j where ${range('s.created_at')} ${reportFilter} group by j.value`,
  ).all(...args(q.since)) as { id: Id; n: number }[];
  const missed = (db.query(
    `select count(*) n from session_reports s, json_each(s.verdict, '$.missed') j where ${range('s.created_at')} ${reportFilter}`,
  ).get(...args(q.since)) as { n: number }).n;
  const memFilter = `${p ? 'and m.project_id = ?' : ''} ${whoSql('m.author_id')}`;
  const reminded = (db.query(
    `select count(*) n from read_logs r where r.kind = 'inject' and ${range('r.at')} ${p ? 'and r.project_id = ?' : ''} ${whoSql('r.member_id')}`,
  ).get(...args(q.since)) as { n: number }).n;
  const created = (db.query(
    `select count(distinct a.target) n from audit_log a join memories m on m.id = a.target
     where ${range('a.at')} ${memFilter} and (a.action in ('approve', 'auto-activate') or (a.action = 'create' and json_extract(a.after, '$.status') = 'active'))`,
  ).get(...args(q.since)) as { n: number }).n;
  const removed = (db.query(
    `select count(*) n from audit_log a join memories m on m.id = a.target
     where ${range('a.at')} ${memFilter} and a.undone_at is null and json_extract(a.before, '$.status') = 'active'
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
    reminded,
  };
}
