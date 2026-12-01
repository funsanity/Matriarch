import type { Database } from 'bun:sqlite';
import type { ApprovalMode, Id, MemoryType } from '@matriarch/shared/types';
import { newId } from '../db/index';
import { httpError } from '../http/errors';

export function typeFromRow(r: any): MemoryType {
  return {
    id: r.id,
    name: r.name,
    threshold: r.threshold,
    approval: r.approval,
    expireDays: r.expire_days ?? null,
    personal: r.personal === 1,
    builtin: r.builtin === 1,
  };
}

export function listTypes(db: Database): MemoryType[] {
  return (db.query('select * from memory_types order by sort, name').all() as any[]).map(typeFromRow);
}

export function getType(db: Database, id: Id): MemoryType | null {
  const r = db.query('select * from memory_types where id = ?').get(id);
  return r ? typeFromRow(r) : null;
}

export function getTypeByName(db: Database, name: string): MemoryType | null {
  const r = db.query('select * from memory_types where name = ?').get(name);
  return r ? typeFromRow(r) : null;
}

/** 按类型的到期天数算新条目的到期时间（无到期天数 → null）。流水线入库与 xlsx 导入共用。 */
export function expiresAtFor(type: MemoryType | null, now: Date): string | null {
  return type?.expireDays ? new Date(now.getTime() + type.expireDays * 86400_000).toISOString() : null;
}

export interface TypeInput { name: string; threshold?: number; approval: ApprovalMode; expireDays?: number | null }

export function createType(db: Database, input: TypeInput): MemoryType {
  if (getTypeByName(db, input.name)) httpError(409, 'CONFLICT', `类型已存在：${input.name}`);
  const id = newId();
  const sort = ((db.query('select max(sort) s from memory_types').get() as any).s ?? 0) + 1;
  db.run('insert into memory_types(id, name, threshold, approval, expire_days, sort) values (?, ?, ?, ?, ?, ?)', [
    id, input.name, input.threshold ?? 85, input.approval, input.expireDays ?? null, sort,
  ]);
  return getType(db, id)!;
}

export function updateType(db: Database, id: Id, patch: Partial<TypeInput>): MemoryType {
  const t = getType(db, id);
  if (!t) httpError(404, 'NOT_FOUND');
  if (patch.name !== undefined && patch.name !== t.name) {
    if (t.builtin) httpError(422, 'VALIDATION', '内置类型不能改名');
    if (getTypeByName(db, patch.name)) httpError(409, 'CONFLICT');
    db.run('update memory_types set name = ? where id = ?', [patch.name, id]);
  }
  if (patch.threshold !== undefined) db.run('update memory_types set threshold = ? where id = ?', [patch.threshold, id]);
  if (patch.approval !== undefined) db.run('update memory_types set approval = ? where id = ?', [patch.approval, id]);
  if (patch.expireDays !== undefined) db.run('update memory_types set expire_days = ? where id = ?', [patch.expireDays, id]);
  return getType(db, id)!;
}

export function deleteType(db: Database, id: Id, migrateTo?: Id): void {
  const t = getType(db, id);
  if (!t) httpError(404, 'NOT_FOUND');
  if (t.personal) httpError(422, 'VALIDATION', '个人记忆类型不可删除');
  const used = (db.query('select count(*) n from memories where type_id = ?').get(id) as any).n > 0;
  if (used) {
    if (!migrateTo) httpError(422, 'MIGRATION_TARGET_REQUIRED', '该类型正在使用，请指定迁移目标');
    const target = getType(db, migrateTo);
    if (!target || target.id === id) httpError(422, 'VALIDATION', '迁移目标无效');
  }
  db.transaction(() => {
    if (used) db.run('update memories set type_id = ? where type_id = ?', [migrateTo!, id]);
    db.run('delete from memory_types where id = ?', [id]);
  })();
}
