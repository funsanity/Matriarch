import type { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import type { Id } from '@matriarch/shared/types';
import { newId } from '../db/index';

export type TokenKind = 'agent' | 'session' | 'handoff';

export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
export const HANDOFF_TTL_MS = 60 * 1000;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** 签发令牌，只存哈希；返回明文（仅此一次）。 */
export function issueToken(
  db: Database,
  memberId: Id,
  kind: TokenKind,
  now: Date,
  opts: { ttlMs?: number; label?: string; payload?: unknown } = {},
): string {
  const token = randomBytes(32).toString('base64url');
  const expires = opts.ttlMs ? new Date(now.getTime() + opts.ttlMs).toISOString() : null;
  db.run(
    'insert into tokens(id, hash, member_id, kind, label, payload, expires_at, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)',
    [newId(), sha256(token), memberId, kind, opts.label ?? null, opts.payload === undefined ? null : JSON.stringify(opts.payload), expires, now.toISOString()],
  );
  return token;
}

export interface ResolvedToken {
  id: Id;
  memberId: Id;
  kind: TokenKind;
  payload: any;
}

/** 解析令牌；过期、已使用（handoff）或不匹配时返回 null。 */
export function resolveToken(db: Database, token: string, now: Date, kinds?: TokenKind[]): ResolvedToken | null {
  const r = db.query('select * from tokens where hash = ?').get(sha256(token)) as any;
  if (!r) return null;
  if (kinds && !kinds.includes(r.kind)) return null;
  if (r.expires_at && Date.parse(r.expires_at) <= now.getTime()) return null;
  if (r.kind === 'handoff' && r.used_at) return null;
  return { id: r.id, memberId: r.member_id, kind: r.kind, payload: r.payload ? JSON.parse(r.payload) : null };
}

/** 一次性使用 handoff 码。 */
export function consumeHandoff(db: Database, code: string, now: Date): ResolvedToken | null {
  const resolved = resolveToken(db, code, now, ['handoff']);
  if (!resolved) return null;
  db.run('update tokens set used_at = ? where hash = ?', [now.toISOString(), sha256(code)]);
  return resolved;
}

export function revokeToken(db: Database, token: string): void {
  db.run('delete from tokens where hash = ?', [sha256(token)]);
}

/** 记录令牌最后使用时间（同一分钟内不重复写）。 */
export function touchToken(db: Database, id: Id, now: Date): void {
  const at = now.toISOString();
  db.run('update tokens set last_used_at = ? where id = ? and (last_used_at is null or last_used_at < ?)', [at, id, new Date(now.getTime() - 60_000).toISOString()]);
}

export interface TokenView { id: Id; kind: TokenKind; createdAt: string; lastUsedAt: string | null }

/** 成员的有效令牌（Agent 令牌与会话；不含明文、哈希与一次性 handoff 码）。 */
export function listTokens(db: Database, memberId: Id, now: Date): TokenView[] {
  const rows = db.query(
    "select id, kind, created_at, last_used_at from tokens where member_id = ? and kind in ('agent', 'session') and (expires_at is null or expires_at > ?) order by created_at, rowid",
  ).all(memberId, now.toISOString()) as any[];
  return rows.map((r) => ({ id: r.id, kind: r.kind, createdAt: r.created_at, lastUsedAt: r.last_used_at ?? null }));
}

/** 按 id 吊销某成员的令牌；返回是否删除。 */
export function revokeTokenById(db: Database, memberId: Id, id: Id): boolean {
  return db.run("delete from tokens where id = ? and member_id = ? and kind in ('agent', 'session')", [id, memberId]).changes > 0;
}

/** 吊销成员某类令牌，可保留一个（当前会话）。 */
export function revokeMemberTokens(db: Database, memberId: Id, kinds: TokenKind[], keepToken?: string): void {
  db.run(
    `delete from tokens where member_id = ? and kind in (${kinds.map(() => '?').join(',')}) and hash != ?`,
    [memberId, ...kinds, keepToken ? sha256(keepToken) : ''],
  );
}
