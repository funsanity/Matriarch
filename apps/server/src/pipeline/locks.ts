/**
 * 进程内按键加锁（服务端是单进程，锁只在内存里，进程重启自然清空，不会留下残锁）。
 *
 * - 同一个键同一时刻只有一个持有者；一次可锁多个键，任一键被占就整体等待。
 * - 防锁死：
 *   1. 等待上限 waitMs：等太久就不再等，直接执行（宁可放行，不让请求卡住）；
 *   2. 租期 leaseMs：持有超过租期视为失效，后来者可以接管；
 *   3. 无论成功还是抛错都在 finally 里释放，且只释放自己仍持有的键（被接管的不会误删）。
 */
export interface KeyedLockOptions {
  /** 最多等待多久（毫秒），超过后不再等待，直接执行。 */
  waitMs: number;
  /** 持有多久（毫秒）后视为失效，允许他人接管。 */
  leaseMs: number;
}

interface Holder {
  token: symbol;
  expiresAt: number;
  released: Promise<void>;
}

export class KeyedLocks {
  private readonly holders = new Map<string, Holder>();
  constructor(private readonly opts: KeyedLockOptions) {}

  /** 当前被持有（且未过租期）的键，供诊断与测试。 */
  held(): string[] {
    const now = Date.now();
    return [...this.holders].filter(([, h]) => h.expiresAt > now).map(([k]) => k).sort();
  }

  async run<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
    const uniq = [...new Set(keys)];
    const deadline = Date.now() + this.opts.waitMs;
    for (;;) {
      const now = Date.now();
      const blocking = uniq.map((k) => this.holders.get(k)).filter((h): h is Holder => !!h && h.expiresAt > now);
      if (blocking.length === 0) break;
      const wait = Math.min(deadline, ...blocking.map((h) => h.expiresAt)) - now;
      if (wait <= 0) return fn(); // 等待超时：放行，不持锁
      await Promise.race([Promise.all(blocking.map((h) => h.released)), sleep(wait)]);
    }
    let release!: () => void;
    const holder: Holder = { token: Symbol('lock'), expiresAt: Date.now() + this.opts.leaseMs, released: new Promise<void>((r) => { release = r; }) };
    for (const k of uniq) this.holders.set(k, holder);
    try {
      return await fn();
    } finally {
      for (const k of uniq) if (this.holders.get(k)?.token === holder.token) this.holders.delete(k);
      release();
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    (t as { unref?: () => void }).unref?.();
  });
}
