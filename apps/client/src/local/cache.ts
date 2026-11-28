import { rmSync } from 'node:fs';
import type { Id, Memory } from '@matriarch/shared/types';
import { homePath } from '../config/home';
import { readJson, safeName, writeJson } from './fs';

const fileFor = (project: string, id: Id) => homePath('cache', safeName(project), 'memories', `${safeName(id)}.json`);

/** 缓存已读取的记忆全文（离线时可再读）。 */
export function cacheMemory(project: string, m: Memory): void {
  writeJson(fileFor(project, m.id), m);
}

export function cachedMemory(project: string, id: Id): Memory | null {
  const m = readJson<Memory | null>(fileFor(project, id), null);
  return m && typeof m === 'object' && m.id === id ? m : null;
}

export function dropCached(project: string, id: Id): void {
  rmSync(fileFor(project, id), { force: true });
}
