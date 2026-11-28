import type { Database } from 'bun:sqlite';
import type { Id } from '@matriarch/shared/types';
import { newId } from '../db/index';
import { httpError } from '../http/errors';

export interface Language { id: Id; name: string }

export function listLanguages(db: Database): Language[] {
  return db.query('select id, name from languages order by sort, name').all() as Language[];
}

function getLanguage(db: Database, id: Id): Language | null {
  return (db.query('select id, name from languages where id = ?').get(id) as Language) ?? null;
}

export function createLanguage(db: Database, name: string): Language {
  if (db.query('select 1 from languages where name = ?').get(name)) httpError(409, 'CONFLICT', `语言已存在：${name}`);
  const id = newId();
  const sort = ((db.query('select max(sort) s from languages').get() as any).s ?? 0) + 1;
  db.run('insert into languages(id, name, sort) values (?, ?, ?)', [id, name, sort]);
  return getLanguage(db, id)!;
}

export function renameLanguage(db: Database, id: Id, name: string): Language {
  if (!getLanguage(db, id)) httpError(404, 'NOT_FOUND');
  const clash = db.query('select id from languages where name = ?').get(name) as any;
  if (clash && clash.id !== id) httpError(409, 'CONFLICT');
  db.run('update languages set name = ? where id = ?', [name, id]);
  return getLanguage(db, id)!;
}

export function deleteLanguage(db: Database, id: Id, migrateTo?: Id): void {
  if (!getLanguage(db, id)) httpError(404, 'NOT_FOUND');
  const rows = (db.query('select id, language_ids from memories').all() as any[]).filter((r) =>
    (JSON.parse(r.language_ids) as Id[]).includes(id),
  );
  if (rows.length > 0) {
    if (!migrateTo) httpError(422, 'MIGRATION_TARGET_REQUIRED', '该语言正在使用，请指定迁移目标');
    if (!getLanguage(db, migrateTo) || migrateTo === id) httpError(422, 'VALIDATION', '迁移目标无效');
  }
  db.transaction(() => {
    for (const r of rows) {
      const ids = (JSON.parse(r.language_ids) as Id[]).map((x) => (x === id ? migrateTo! : x));
      db.run('update memories set language_ids = ? where id = ?', [JSON.stringify([...new Set(ids)]), r.id]);
    }
    db.run('delete from languages where id = ?', [id]);
  })();
}
