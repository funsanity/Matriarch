import type { Database } from 'bun:sqlite';
import type { Id, NotificationKind } from '@matriarch/shared/types';
import { newId } from '../db';

/** 直接写一条通知给指定成员（静音者跳过）。按配置解析接收者的 notify() 建立在它之上。 */
export function deliver(db: Database, memberId: Id, kind: NotificationKind, payload: unknown, now: Date = new Date()): Id | null {
  if (db.query('select 1 from mutes where member_id = ? and kind = ?').get(memberId, kind)) return null;
  const id = newId();
  db.run('insert into notifications(id, member_id, kind, payload, created_at) values (?, ?, ?, ?, ?)', [id, memberId, kind, JSON.stringify(payload ?? {}), now.toISOString()]);
  return id;
}
