import type { Database } from 'bun:sqlite';
import type { NotificationKind, Recipient } from '@matriarch/shared/types';
import { newId, nowIso } from './index';

export const DEFAULT_ADMIN = { name: 'admin', password: '7410' };

export const DEFAULT_NOTIFICATION_CONFIG: Record<Exclude<NotificationKind, 'capture-reminder'>, Recipient[]> = {
  'memory-active': ['author'],
  'returned-to-author': ['author'],
  deleted: ['author', 'favoriters'],
  merged: ['author', 'favoriters'],
  updated: ['author', 'favoriters'],
  expired: ['author', 'favoriters'],
  'ai-paused': ['admins'],
  'favorite-changed': ['favoriters'],
  promoted: ['author', 'favoriters'],
  overturned: ['author', 'admins'],
  'weekly-brief': ['admins', 'maintainers'],
  'pit-recurred': ['author', 'maintainers'],
};

const DEFAULT_TYPES = [
  { name: '项目知识', approval: 'approver', expireDays: null, personal: 0 },
  { name: '团队标准', approval: 'human', expireDays: null, personal: 0 },
  { name: '临时记忆', approval: 'approver', expireDays: 30, personal: 0 },
  { name: '个人记忆', approval: 'approver', expireDays: null, personal: 1 },
] as const;

const DEFAULT_LANGUAGES = ['TypeScript', 'JavaScript', 'C#', 'Lua', 'Python'];

/** 写入默认数据；幂等。 */
export function seed(db: Database): void {
  const now = nowIso();
  db.transaction(() => {
    const admin = db.query('select id from members where name = ?').get(DEFAULT_ADMIN.name);
    if (!admin) {
      const id = newId();
      db.run(
        `insert into members(id, name, kind, is_admin, using_default_password, created_at)
         values (?, ?, 'human', 1, 1, ?)`,
        [id, DEFAULT_ADMIN.name, now],
      );
      db.run('insert into credentials(member_id, password_hash) values (?, ?)', [
        id,
        Bun.password.hashSync(DEFAULT_ADMIN.password),
      ]);
    }

    DEFAULT_TYPES.forEach((t, i) => {
      db.run(
        `insert into memory_types(id, name, threshold, approval, expire_days, personal, builtin, sort)
         values (?, ?, 85, ?, ?, ?, 1, ?) on conflict(name) do nothing`,
        [newId(), t.name, t.approval, t.expireDays, t.personal, i],
      );
    });

    DEFAULT_LANGUAGES.forEach((name, i) => {
      db.run('insert into languages(id, name, sort) values (?, ?, ?) on conflict(name) do nothing', [newId(), name, i]);
    });

    db.run(
      `insert into projects(id, code, name, builtin, created_at) values (?, 'public', '公共知识库', 1, ?)
       on conflict(code) do nothing`,
      [newId(), now],
    );

    for (const [kind, recipients] of Object.entries(DEFAULT_NOTIFICATION_CONFIG)) {
      db.run(
        'insert into notification_config(kind, enabled, recipients) values (?, 1, ?) on conflict(kind) do nothing',
        [kind, JSON.stringify(recipients)],
      );
    }
  })();
}
