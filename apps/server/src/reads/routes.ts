import type { Hono } from 'hono';
import { z } from 'zod';
import { can } from '@matriarch/shared/permissions';
import type { Id } from '@matriarch/shared/types';
import type { AppEnv } from '../app';
import { assertCan, requireAuth } from '../auth/middleware';
import { getProject } from '../catalog/projects';
import { httpError } from '../http/errors';
import { getMember, projectRoleOf } from '../members/repo';
import { getMemory } from '../memories/store';
import { readFromRow, ReadLogEntry, recordReads, recordSessionReport, Verdict } from './service';

function titlesFor(db: import('bun:sqlite').Database, ids: Id[]): Record<Id, string> {
  const uniq = [...new Set(ids)].slice(0, 500);
  if (uniq.length === 0) return {};
  const rows = db.query(`select id, title from memories where id in (${uniq.map(() => '?').join(',')})`).all(...uniq) as { id: Id; title: string }[];
  return Object.fromEntries(rows.map((r) => [r.id, r.title]));
}

const ReadsBody = z.object({ projectId: z.string().optional(), entries: z.array(ReadLogEntry).max(500) });
const ReportBody = z.object({ sessionKey: z.string().min(1).max(200), tool: z.string().min(1).max(50), projectId: z.string().min(1), verdict: Verdict });

export function registerReadRoutes(app: Hono<AppEnv>): void {
  app.post('/api/v1/reads', requireAuth, async (c) => {
    const { db } = c.get('deps');
    const me = c.get('member');
    const body = ReadsBody.parse(await c.req.json());
    let projectId: Id | null = body.projectId ?? null;
    if (!projectId) {
      const firstId = body.entries.flatMap((e) => e.memoryIds)[0];
      projectId = firstId ? getMemory(db, firstId)?.projectId ?? null : null;
    }
    if (projectId) {
      if (!getProject(db, projectId)) httpError(404, 'NOT_FOUND');
      assertCan(c, me, 'memory.read', projectId);
    }
    return c.json({ recorded: recordReads(db, me, projectId, body.entries) });
  });

  /** 可见性：本人、本人负责的 Agent、管理员；项目 readlog.viewProject 可看该项目的记录。 */
  app.get('/api/v1/reads', requireAuth, (c) => {
    const { db } = c.get('deps');
    const me = c.get('member');
    const memberId = c.req.query('member') || me.id;
    const session = c.req.query('session');
    const target = getMember(db, memberId);
    if (!target) httpError(404, 'NOT_FOUND');
    const full = me.isAdmin || target.id === me.id || target.ownerId === me.id;
    const where = ['member_id = ?'];
    const args: string[] = [memberId];
    if (session) (where.push('session_key = ?'), args.push(session));
    let rows = db.query(`select * from read_logs where ${where.join(' and ')} order by at desc limit 1000`).all(...args) as any[];
    if (!full) {
      const viewable = new Map<string, boolean>();
      const ok = (pid: string | null) => {
        if (!pid) return false;
        if (!viewable.has(pid)) viewable.set(pid, can(me, 'readlog.viewProject', projectRoleOf(db, me.id, pid)));
        return viewable.get(pid)!;
      };
      const hasAny = (db.query("select 1 from project_roles where member_id = ? and role = 'maintainer'").get(me.id) as unknown) !== null;
      if (!hasAny) httpError(403, 'FORBIDDEN');
      rows = rows.filter((r) => ok(r.project_id));
    }
    const reads = rows.map(readFromRow);
    return c.json({ reads, titles: titlesFor(db, reads.flatMap((r) => r.memoryIds)) });
  });

  /** 某条记忆被谁读过（含召回理由）与避坑次数；无项目读取记录权限时只含本人与本人 Agent 的。 */
  app.get('/api/v1/memories/:id/reads', requireAuth, (c) => {
    const { db } = c.get('deps');
    const me = c.get('member');
    const m = getMemory(db, c.req.param('id'));
    if (!m) httpError(404, 'NOT_FOUND');
    assertCan(c, me, 'memory.read', m.projectId);
    const rows = db.query(
      `select r.*, mb.name member_name, mb.owner_id from read_logs r join members mb on mb.id = r.member_id
       where exists (select 1 from json_each(r.memory_ids) j where j.value = ?) order by r.at desc limit 200`,
    ).all(m.id) as any[];
    const full = me.isAdmin || can(me, 'readlog.viewProject', projectRoleOf(db, me.id, m.projectId));
    const visible = full ? rows : rows.filter((r) => r.member_id === me.id || r.owner_id === me.id);
    const avoided = (db.query('select avoided_total n from memories where id = ?').get(m.id) as { n: number } | null)?.n ?? 0;
    return c.json({ reads: visible.map((r) => ({ ...readFromRow(r), memberName: r.member_name })), avoided });
  });

  app.post('/api/v1/sessions/report', requireAuth, async (c) => {
    const { db, now } = c.get('deps');
    const me = c.get('member');
    const body = ReportBody.parse(await c.req.json());
    if (!getProject(db, body.projectId)) httpError(404, 'NOT_FOUND');
    assertCan(c, me, 'memory.read', body.projectId);
    recordSessionReport(db, me, body, now());
    return c.json({ ok: true });
  });
}
