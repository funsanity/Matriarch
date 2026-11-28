import type { Database } from 'bun:sqlite';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { Id, Member } from '@matriarch/shared/types';
import type { AppEnv } from '../app';
import { actorOf } from '../audit/log';
import { undo } from '../audit/undo';
import { assertCan, assertCanIn, requireAuth } from '../auth/middleware';
import { httpError } from '../http/errors';
import { getMemory, getSnapshot } from '../memories/store';
import { notify } from '../notify/deliver';
import { humanOnly } from '../settings/ai-guard';
import { checkGuard } from './guard';
import { spotFromRow } from './sample';

const STATUSES = ['pending', 'confirmed', 'overturned'] as const;

function canHandle(db: Database, me: Member, projectId: Id): boolean {
  try {
    assertCanIn(db, me, 'event.resolve', projectId);
    return true;
  } catch {
    return false;
  }
}

const contentOf = (m: any) => (m ? { title: m.title, summary: m.summary, body: m.body, triggers: m.triggers, version: m.version } : null);

/** 卡片：决定、理由、前后对比、证据。 */
function card(db: Database, r: any) {
  const sc = spotFromRow(r);
  const memories = sc.memoryIds.map((id) => getMemory(db, id)).filter(Boolean).map((m) => ({
    id: m!.id, projectId: m!.projectId, title: m!.title, summary: m!.summary, status: m!.status, evidence: m!.evidence,
    review: m!.review, verification: m!.body.verification,
  }));
  const proposal = db.query('select reason, kind from proposals where audit_id = ?').get(sc.auditId) as { reason: string; kind: string } | null;
  const before = sc.before as { version?: number; target?: { id: Id; version: number } } | null;
  const after = sc.after as { version?: number; target?: { id: Id; version: number } } | null;
  let diff: { before: unknown; after: unknown } | null = null;
  const target = after?.target?.id ?? sc.memoryIds[0];
  const bv = before?.target?.version ?? before?.version;
  const av = after?.target?.version ?? after?.version;
  if (target && bv && av && bv !== av) diff = { before: contentOf(getSnapshot(db, target, bv)), after: contentOf(getSnapshot(db, target, av)) };
  return { ...sc, reason: proposal?.reason || sc.reason, memories, diff };
}

function loadCard(c: any): any {
  const { db } = c.get('deps');
  const r = db.query('select * from spot_checks where id = ?').get(c.req.param('id'));
  if (!r) httpError(404, 'NOT_FOUND');
  const sc = spotFromRow(r);
  const first = sc.memoryIds.map((id) => getMemory(db, id)).find(Boolean);
  assertCan(c, c.get('member'), 'event.resolve', first?.projectId ?? null);
  if (sc.status !== 'pending') httpError(409, 'CONFLICT', '该抽查已处理');
  return { sc, first };
}

export function registerSpotCheckRoutes(app: Hono<AppEnv>): void {
  app.get('/api/v1/spot-checks', requireAuth, humanOnly, (c) => {
    const { db } = c.get('deps');
    const me = c.get('member');
    const status = (c.req.query('status') ?? 'pending') as (typeof STATUSES)[number];
    if (!STATUSES.includes(status)) httpError(422, 'VALIDATION', '未知状态');
    const rows = db.query('select * from spot_checks where status = ? order by created_at asc, id asc limit 500').all(status) as any[];
    const cards = rows.map((r) => card(db, r)).filter((x) => me.isAdmin || x.memories.some((m) => canHandle(db, me, m.projectId)));
    return c.json({ spotChecks: cards.slice(0, Math.min(Number(c.req.query('limit') ?? 100), 500)) });
  });

  app.post('/api/v1/spot-checks/:id/confirm', requireAuth, humanOnly, (c) => {
    const { db, now } = c.get('deps');
    const { sc } = loadCard(c);
    db.run("update spot_checks set status = 'confirmed', decided_by = ?, decided_at = ? where id = ?", [c.get('member').id, now().toISOString(), sc.id]);
    checkGuard(db, sc.role, now());
    return c.json({ spotCheck: spotFromRow(db.query('select * from spot_checks where id = ?').get(sc.id)) });
  });

  app.post('/api/v1/spot-checks/:id/overturn', requireAuth, humanOnly, async (c) => {
    const { db, now } = c.get('deps');
    const me = c.get('member');
    const { sc, first } = loadCard(c);
    const { note } = z.object({ note: z.string().max(2000).optional() }).parse(await c.req.json().catch(() => ({})));
    const at = now();
    db.transaction(() => {
      const undone = db.query('select undone_at from audit_log where id = ?').get(sc.auditId) as { undone_at: string | null } | null;
      if (undone && !undone.undone_at) undo(db, sc.auditId, actorOf(me), at);
      db.run("update spot_checks set status = 'overturned', decided_by = ?, decided_at = ?, note = ? where id = ?", [me.id, at.toISOString(), note ?? null, sc.id]);
      const memory = first ? getMemory(db, first.id) ?? undefined : undefined;
      notify(db, 'overturned', {
        memory,
        exclude: [me.id],
        payload: { spotCheckId: sc.id, memoryId: memory?.id ?? null, title: memory?.title ?? '', projectId: memory?.projectId ?? null, action: sc.action, role: sc.role, note: note ?? null },
      }, at);
    })();
    checkGuard(db, sc.role, at);
    return c.json({ spotCheck: spotFromRow(db.query('select * from spot_checks where id = ?').get(sc.id)) });
  });
}
