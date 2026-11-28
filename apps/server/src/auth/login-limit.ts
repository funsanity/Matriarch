import type { Database } from 'bun:sqlite';
import type { Context } from 'hono';

export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_LOCK_MS = 10 * 60 * 1000;

/** 连接的对端地址（Bun.serve 把 server 作为 env 传入）；取不到返回 null。不信任 X-Forwarded-For，避免伪造绕过。 */
export function clientIp(c: Context): string | null {
  try {
    const env = c.env as { requestIP?: (req: Request) => { address?: string } | null } | undefined;
    return env?.requestIP?.(c.req.raw)?.address || null;
  } catch {
    return null;
  }
}

export function loginKeys(name: string, ip: string | null): string[] {
  return [`name:${name.trim().toLowerCase()}`, ...(ip ? [`ip:${ip}`] : [])];
}

/** 任一键处于锁定期 → true。锁定期已过的键清零。 */
export function isLoginLocked(db: Database, keys: string[], now: Date): boolean {
  let locked = false;
  for (const key of keys) {
    const r = db.query('select locked_until from login_failures where key = ?').get(key) as { locked_until: string | null } | null;
    if (!r?.locked_until) continue;
    if (Date.parse(r.locked_until) > now.getTime()) locked = true;
    else db.run('delete from login_failures where key = ?', [key]);
  }
  return locked;
}

/** 记一次失败；连续达到上限时锁定 LOGIN_LOCK_MS。 */
export function recordLoginFailure(db: Database, keys: string[], now: Date): void {
  const at = now.toISOString();
  const lockUntil = new Date(now.getTime() + LOGIN_LOCK_MS).toISOString();
  for (const key of keys) {
    db.run(
      `insert into login_failures(key, count, locked_until, updated_at) values (?, 1, null, ?)
       on conflict(key) do update set count = count + 1, updated_at = excluded.updated_at`,
      [key, at],
    );
    db.run('update login_failures set locked_until = ? where key = ? and count >= ? and locked_until is null', [lockUntil, key, LOGIN_MAX_FAILURES]);
  }
}

export function clearLoginFailures(db: Database, keys: string[]): void {
  for (const key of keys) db.run('delete from login_failures where key = ?', [key]);
}
