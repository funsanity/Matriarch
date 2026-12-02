import { Database } from 'bun:sqlite';
import { monotonicFactory } from 'ulid';
import schemaV1 from './schema.sql' with { type: 'text' };
import schemaV2 from './schema-v2.sql' with { type: 'text' };
import schemaV3 from './schema-v3.sql' with { type: 'text' };
import schemaV4 from './schema-v4.sql' with { type: 'text' };
import schemaV5 from './schema-v5.sql' with { type: 'text' };
import schemaV6 from './schema-v6.sql' with { type: 'text' };

const MIGRATIONS: string[] = [schemaV1, schemaV2, schemaV3, schemaV4, schemaV5, schemaV6];

const ulid = monotonicFactory();
export function newId(): string {
  return ulid();
}

export function nowIso(now: Date = new Date()): string {
  return now.toISOString();
}

/** 打开数据库并执行迁移；开启 WAL 与外键。 */
export function openDb(path: string | ':memory:'): Database {
  const db = new Database(path, { create: true, strict: false });
  // 外部进程（如 Litestream 备份）会短暂加锁：等待最多 5 秒再报 SQLITE_BUSY，而不是立即失败
  db.run('pragma busy_timeout = 5000');
  // 事务一律 BEGIN IMMEDIATE：先读后写的延迟事务在外部进程中途写入后会直接报 SQLITE_BUSY（不走等待）
  const deferredTx = db.transaction.bind(db);
  db.transaction = ((fn: (...args: any[]) => any) => deferredTx(fn).immediate) as typeof db.transaction;
  db.run('pragma journal_mode = WAL');
  db.run('pragma foreign_keys = ON');
  db.run('create table if not exists schema_version (version integer not null)');
  const current = (db.query('select max(version) as v from schema_version').get() as { v: number | null }).v ?? 0;
  MIGRATIONS.forEach((sql, i) => {
    const version = i + 1;
    if (version <= current) return;
    db.transaction(() => {
      db.exec(sql);
      db.run('insert into schema_version(version) values (?)', [version]);
    })();
  });
  return db;
}

/** 递增并返回命名计数器（用于记忆变更序号等）。 */
export function nextSeq(db: Database, name: string): number {
  db.run(
    'insert into counters(name, value) values (?, 1) on conflict(name) do update set value = value + 1',
    [name],
  );
  return (db.query('select value from counters where name = ?').get(name) as { value: number }).value;
}

export const json = {
  parse<T>(s: string | null | undefined, fallback: T): T {
    if (s == null) return fallback;
    try {
      return JSON.parse(s) as T;
    } catch {
      return fallback;
    }
  },
  str(v: unknown): string {
    return JSON.stringify(v ?? null);
  },
};
