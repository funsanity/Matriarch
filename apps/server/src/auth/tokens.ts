import type { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import type { Id } from '@matriarch/shared/types';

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
    'insert into tokens(hash, member_id, kind, label, payload, expires_at, created_at) values (?, ?, ?, ?, ?, ?, ?)',
    [sha256(token), memberId, kind, opts.label ?? null, opts.payload === undefined ? null : JSON.stringify(opts.payload), expires, now.toISOString()],
  );
  return token;
}

export interface ResolvedToken {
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
  return { memberId: r.member_id, kind: r.kind, payload: r.payload ? JSON.parse(r.payload) : null };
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
