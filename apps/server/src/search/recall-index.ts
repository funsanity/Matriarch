import type { Database } from 'bun:sqlite';
import type { Id, RecallEntry } from '@matriarch/shared/types';
import { memoryFromRow } from '../memories/store';
import { toRecallEntry } from './ranking';

export interface RecallDelta { upserts: RecallEntry[]; removed: Id[]; cursor: number }

/** 导出召回索引增量：cursor 之后变更过的记忆；生效的进 upserts，其余进 removed。 */
export function exportRecallIndex(db: Database, projectIds: Id[], cursor: number): RecallDelta {
  const current = (db.query("select value from counters where name = 'memories'").get() as { value: number } | null)?.value ?? 0;
  if (projectIds.length === 0) return { upserts: [], removed: [], cursor: current };
  const rows = db.query(
    `select * from memories where change_seq > ? and change_seq <= ? and project_id in (${projectIds.map(() => '?').join(',')})`,
  ).all(cursor, current, ...projectIds) as any[];
  const upserts: RecallEntry[] = [];
  const removed: Id[] = [];
  for (const r of rows) {
    if (r.status === 'active') upserts.push(toRecallEntry(db, memoryFromRow(r), r.avoided_total ?? 0));
    else if (cursor > 0) removed.push(r.id);
  }
  return { upserts, removed, cursor: current };
}
