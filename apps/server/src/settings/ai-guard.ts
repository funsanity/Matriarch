import type { Database } from 'bun:sqlite';
import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../app';
import type { Actor } from '../audit/log';
import { httpError } from '../http/errors';
import { getSettings } from './store';

export type AiOp = 'generate' | 'review' | 'auto-activate' | 'agent-write';

const resumedListeners = new WeakMap<Database, (() => void)[]>();

export function onAiResumed(db: Database, fn: () => void): void {
  resumedListeners.set(db, [...(resumedListeners.get(db) ?? []), fn]);
}

export function emitAiResumed(db: Database): void {
  for (const fn of resumedListeners.get(db) ?? []) {
    try {
      fn();
    } catch (err) {
      console.error('ai resumed listener failed', err);
    }
  }
}

/** 递增并返回某范围今日计数。 */
export function bumpDaily(db: Database, scope: string, now: Date): number {
  const day = now.toISOString().slice(0, 10);
  db.run('insert into daily_counts(day, scope, count) values (?, ?, 1) on conflict(day, scope) do update set count = count + 1', [day, scope]);
  return (db.query('select count from daily_counts where day = ? and scope = ?').get(day, scope) as { count: number }).count;
}

export function dailyCount(db: Database, scope: string, now: Date): number {
  const day = now.toISOString().slice(0, 10);
  return (db.query('select count from daily_counts where day = ? and scope = ?').get(day, scope) as { count: number } | null)?.count ?? 0;
}

/**
 * 检查 AI 操作是否允许：暂停时系统 AI 与 Agent 写操作一律 423；
 * 系统 AI 每日操作数超出 perDay 也 423（通过时计数 +1）。人类不受影响。
 */
export function assertAiAllowed(db: Database, actor: Actor, op: AiOp, now: Date = new Date()): void {
  if (actor.kind === 'human') return;
  const settings = getSettings(db);
  if (settings.aiPaused && (actor.kind === 'system-ai' || op === 'agent-write')) {
    httpError(423, 'AI_PAUSED', 'AI 自动操作已暂停');
  }
  if (actor.kind === 'system-ai') {
    const scope = `ai:${actor.role}`;
    if (dailyCount(db, scope, now) >= settings.aiLimits.perDay) httpError(423, 'AI_PAUSED', `今日 ${actor.role} 操作已达上限`);
    bumpDaily(db, scope, now);
  }
}

/** 路由中间件：只有人类成员可用（模型配置等可执行外部程序或外发密钥的操作）。 */
export const humanOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get('member').kind !== 'human') httpError(403, 'FORBIDDEN', '此操作只能由人类成员执行');
  await next();
};

/** 路由中间件：Agent 成员的写操作在暂停期间被拒绝。 */
export const guardAgentWrite: MiddlewareHandler<AppEnv> = async (c, next) => {
  const m = c.get('member');
  if (m.kind === 'agent') assertAiAllowed(c.get('deps').db, { kind: 'agent', memberId: m.id }, 'agent-write', c.get('deps').now());
  await next();
};
