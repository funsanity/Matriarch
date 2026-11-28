import type { Database } from 'bun:sqlite';

/** 删除超过保留期的读取明细；删除前把"读取全文"次数汇总进 memories.reads_total。返回删除条数。 */
export function purgeOldReads(db: Database, retentionDays: number, now: Date = new Date()): number {
  const cutoff = new Date(now.getTime() - retentionDays * 86400_000).toISOString();
  return db.transaction(() => {
    db.run(
      `update memories set reads_total = reads_total + (
         select count(*) from read_logs r, json_each(r.memory_ids) j where r.kind = 'get' and r.at < ? and j.value = memories.id)
       where id in (select j.value from read_logs r, json_each(r.memory_ids) j where r.kind = 'get' and r.at < ?)`,
      [cutoff, cutoff],
    );
    return db.run('delete from read_logs where at < ?', [cutoff]).changes;
  })();
}
