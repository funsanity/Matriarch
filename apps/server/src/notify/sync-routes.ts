import type { Database } from 'bun:sqlite';
import type { Hono } from 'hono';
import { guardAgentWrite } from '../settings/ai-guard';
import { z } from 'zod';
import type { Id, Notification, NotificationKind } from '@matriarch/shared/types';
import type { AppEnv } from '../app';
import { assertCan, requireAuth, requirePerm } from '../auth/middleware';
import { getProject, publicProjectId } from '../catalog/projects';
import { httpError } from '../http/errors';
import { onMemoryChanged, type MemoryChange } from '../memories/store';
import { tierInfo } from '../search/tiers';
import { exportRecallIndex } from '../search/recall-index';
import { getSettings } from '../settings/store';
import { ConfigPatch, getNotificationConfig, patchNotificationConfig } from './config';
import { notify } from './deliver';

const SYNC_LIMIT = 200;
const KINDS: NotificationKind[] = ['memory-active', 'returned-to-author', 'deleted', 'merged', 'updated', 'expired', 'ai-paused', 'favorite-changed', 'capture-reminder', 'promoted', 'overturned', 'weekly-brief', 'pit-recurred'];
const MutesBody = z.object({ kinds: z.array(z.enum(KINDS as [NotificationKind, ...NotificationKind[]])).max(KINDS.length) });

const CHANGE_KIND: Record<MemoryChange, NotificationKind> = {
  activated: 'memory-active',
  updated: 'updated',
  deleted: 'deleted',
  merged: 'merged',
  expired: 'expired',
};

/** 记忆变更 → 通知（操作者本人不通知）。每个 db 只注册一次。 */
const wired = new WeakSet<Database>();
export function wireMemoryNotifications(db: Database, now: () => Date): void {
  if (wired.has(db)) return;
  wired.add(db);
  onMemoryChanged(db, (memory, change, actor) => {
    notify(db, CHANGE_KIND[change], { memory, exclude: actor.kind === 'system-ai' ? [] : [actor.memberId] }, now());
  });
}

function notificationFromRow(r: any): Notification {
  return { id: r.id, seq: r.seq, kind: r.kind, payload: JSON.parse(r.payload), createdAt: r.created_at, readAt: r.read_at };
}

/** cursor = "<通知 seq>.<召回 change_seq>"。 */
function parseCursor(raw: string | undefined): { n: number; r: number } {
  if (!raw) return { n: 0, r: 0 };
  const m = /^(\d+)\.(\d+)$/.exec(raw);
  if (!m) httpError(422, 'VALIDATION', 'cursor 格式错误');
  return { n: Number(m[1]), r: Number(m[2]) };
}

export function registerSyncRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/sync', requireAuth, (c) => {
    const { db } = c.get('deps');
    const me = c.get('member');
    const project = c.req.query('project');
    if (!project || !getProject(db, project)) httpError(422, 'VALIDATION', 'project 无效');
    assertCan(c, me, 'memory.read', project);
    const cur = parseCursor(c.req.query('cursor'));
    const rows = db.query('select * from notifications where member_id = ? and seq > ? order by seq limit ?').all(me.id, cur.n, SYNC_LIMIT) as any[];
    const notifications = rows.map(notificationFromRow);
    const recall = exportRecallIndex(db, [...new Set<Id>([project, publicProjectId(db)])], cur.r);
    const settings = getSettings(db);
    return c.json({
      notifications,
      recall: { upserts: recall.upserts, removed: recall.removed },
      cursor: `${notifications.at(-1)?.seq ?? cur.n}.${recall.cursor}`,
      pollSeconds: settings.pollSeconds,
      aiPaused: settings.aiPaused,
      budget: settings.recall,
      realtime: settings.realtime,
      retrieval: { promptSemantic: settings.retrieval.promptSemantic, tier: tierInfo(db, me, settings).effective },
    });
  });

  app.post('/api/v1/notifications/:id/read', requireAuth, (c) => {
    const { db, now } = c.get('deps');
    const r = db.run('update notifications set read_at = coalesce(read_at, ?) where id = ? and member_id = ?', [now().toISOString(), c.req.param('id'), c.get('member').id]);
    if (r.changes === 0) httpError(404, 'NOT_FOUND');
    return c.json({ ok: true });
  });

  app.get('/api/v1/notification-config', requireAuth, requirePerm('admin.settings'), (c) => c.json({ config: getNotificationConfig(c.get('deps').db) }));
  app.put('/api/v1/notification-config', requireAuth, requirePerm('admin.settings'), guardAgentWrite, async (c) =>
    c.json({ config: patchNotificationConfig(c.get('deps').db, ConfigPatch.parse(await c.req.json())) }),
  );

  app.get('/api/v1/me/mutes', requireAuth, (c) => {
    const rows = c.get('deps').db.query('select kind from mutes where member_id = ?').all(c.get('member').id) as { kind: NotificationKind }[];
    return c.json({ kinds: rows.map((r) => r.kind) });
  });
  app.put('/api/v1/me/mutes', requireAuth, async (c) => {
    const { db } = c.get('deps');
    const me = c.get('member');
    const { kinds } = MutesBody.parse(await c.req.json());
    db.transaction(() => {
      db.run('delete from mutes where member_id = ?', [me.id]);
      for (const k of new Set(kinds)) db.run('insert into mutes(member_id, kind) values (?, ?)', [me.id, k]);
    })();
    return c.json({ kinds: [...new Set(kinds)] });
  });
}
