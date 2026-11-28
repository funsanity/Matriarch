import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { monotonicFactory } from 'ulid';
import { Api, ApiError, ApiUnavailable } from '../api/client';
import { homePath } from '../config/home';
import { readJson, writeJson } from './fs';

export type QueueKind = 'reads' | 'report' | 'event';

interface QueueItem {
  kind: QueueKind;
  body: unknown;
  /** 档案名；为空表示任意档案都可上传。 */
  scope?: string;
  createdAt: string;
}

const PATHS: Record<QueueKind, string> = { reads: '/reads', report: '/sessions/report', event: '/events' };
const ulid = monotonicFactory();
const dir = () => homePath('queue');
const MAX_ITEMS = 5000;

/** 离线待传：写入 queue/<ulid>.json（超过上限时丢弃最旧的）。 */
export function enqueue(kind: QueueKind, body: unknown, scope?: string): void {
  writeJson(join(dir(), `${ulid()}.json`), { kind, body, scope, createdAt: new Date().toISOString() } satisfies QueueItem);
  const files = listFiles();
  for (const f of files.slice(0, Math.max(0, files.length - MAX_ITEMS))) rmSync(join(dir(), f), { force: true });
}

function listFiles(): string[] {
  if (!existsSync(dir())) return [];
  return readdirSync(dir()).filter((f) => f.endsWith('.json')).sort();
}

export function queuedCount(): number {
  return listFiles().length;
}

function moveToFailed(file: string): void {
  mkdirSync(join(dir(), 'failed'), { recursive: true });
  renameSync(join(dir(), file), join(dir(), 'failed', file));
}

/** 按顺序上传；不可达时停下保留剩余；服务端拒绝（4xx，401/408/429 除外）的条目移到 failed/。 */
export async function flushQueue(api: Api, scope?: string): Promise<{ sent: number; dropped: number; remaining: number }> {
  let sent = 0;
  let dropped = 0;
  for (const file of listFiles()) {
    const item = readJson<QueueItem | null>(join(dir(), file), null);
    if (!item || !(item.kind in PATHS)) {
      moveToFailed(file);
      continue;
    }
    if (item.scope && scope && item.scope !== scope) continue;
    try {
      await api.post(PATHS[item.kind], item.body);
      rmSync(join(dir(), file), { force: true });
      sent++;
    } catch (err) {
      if (err instanceof ApiUnavailable) break;
      if (err instanceof ApiError && err.status >= 400 && err.status < 500 && ![401, 408, 429].includes(err.status)) {
        moveToFailed(file);
        dropped++;
        continue;
      }
      break;
    }
  }
  return { sent, dropped, remaining: queuedCount() };
}
