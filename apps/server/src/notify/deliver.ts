import type { Database } from 'bun:sqlite';
import type { Id, Memory, NotificationKind, Recipient } from '@matriarch/shared/types';
import { newId } from '../db';
import { getMember } from '../members/repo';
import { getNotificationConfig, isConfigurable } from './config';
import { memberTopic, publishHint } from '../ws';

/** 直接写一条通知给指定成员（静音者跳过）。 */
export function deliver(db: Database, memberId: Id, kind: NotificationKind, payload: unknown, now: Date = new Date()): Id | null {
  if (db.query('select 1 from mutes where member_id = ? and kind = ?').get(memberId, kind)) return null;
  const id = newId();
  db.run('insert into notifications(id, member_id, kind, payload, created_at) values (?, ?, ?, ?, ?)', [id, memberId, kind, JSON.stringify(payload ?? {}), now.toISOString()]);
  publishHint(db, memberTopic(memberId), 'notification'); // 可选 WebSocket：只提示"有新通知"
  return id;
}

export interface NotifyContext {
  memory?: Memory;
  projectId?: Id;
  /** 没有 memory 时用于解析 "author"。 */
  authorId?: Id;
  payload?: unknown;
  extraRecipients?: Id[];
  /** 不通知这些成员（通常是操作者本人）。 */
  exclude?: Id[];
}

function resolve(db: Database, r: Recipient, ctx: NotifyContext): Id[] {
  const projectId = ctx.projectId ?? ctx.memory?.projectId;
  switch (r) {
    case 'author': {
      const a = ctx.memory?.authorId ?? ctx.authorId;
      return a ? [a] : [];
    }
    case 'favoriters':
      return ctx.memory ? (db.query('select member_id from favorites where memory_id = ?').all(ctx.memory.id) as any[]).map((x) => x.member_id) : [];
    case 'maintainers':
      return projectId ? (db.query("select member_id from project_roles where project_id = ? and role = 'maintainer'").all(projectId) as any[]).map((x) => x.member_id) : [];
    case 'admins':
      return (db.query('select id from members where is_admin = 1 and disabled = 0').all() as any[]).map((x) => x.id);
  }
}

/** 按通知配置表解析接收者并投递；Agent 接收者的通知同时投递给其负责人；排除静音者与 exclude。 */
export function notify(db: Database, kind: NotificationKind, ctx: NotifyContext, now: Date = new Date()): Id[] {
  const ids = new Set<Id>(ctx.extraRecipients ?? []);
  if (isConfigurable(kind)) {
    const cfg = getNotificationConfig(db)[kind];
    if (!cfg.enabled) return [];
    for (const r of cfg.recipients) for (const id of resolve(db, r, ctx)) ids.add(id);
  }
  for (const id of [...ids]) {
    const m = getMember(db, id);
    if (!m || m.disabled) ids.delete(id);
    else if (m.kind === 'agent' && m.ownerId) ids.add(m.ownerId);
  }
  for (const id of ctx.exclude ?? []) ids.delete(id);
  const payload = ctx.payload ?? (ctx.memory ? { memoryId: ctx.memory.id, title: ctx.memory.title, projectId: ctx.memory.projectId } : {});
  const delivered: Id[] = [];
  for (const id of ids) if (deliver(db, id, kind, payload, now)) delivered.push(id);
  return delivered;
}
