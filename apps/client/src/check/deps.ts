import type { Id } from '@matriarch/shared/types';
import type { Binding } from '../config/binding';
import { homePath } from '../config/home';
import { readJson, safeName, writeJson } from '../local/fs';
import { enqueue } from '../local/queue';
import type { RecallIndex } from '../local/recall-index';
import { installedVersions, satisfies } from './versions';

export interface DepChange { pkg: string; from: string | null; to: string }
interface DepsSnapshot { versions: Record<string, string>; at: string }

const snapshotFile = (project: string) => homePath('cache', safeName(project), 'deps.json');

/**
 * 依赖升级检测（设计 §6.3、§9）：与上次同步时的依赖快照比较。
 * 首次只建快照不上报；之后对 appliesTo 含变更包、且新版本不满足范围的记忆
 * 入队 version-mismatch { pkg, from, to, range, reason: 'upgrade' }（服务端据此触发复审）。
 * 快照随即更新，同一次升级不重复上报。删除的依赖不算升级。
 */
export function detectUpgrades(binding: Binding, index: RecallIndex): { changed: DepChange[]; reported: Id[] } {
  const current = installedVersions(binding.repoRoot);
  const file = snapshotFile(binding.project);
  const prev = readJson<DepsSnapshot | null>(file, null);
  writeJson(file, { versions: current, at: new Date().toISOString() } satisfies DepsSnapshot);
  if (!prev || typeof prev !== 'object' || !prev.versions || typeof prev.versions !== 'object') return { changed: [], reported: [] };

  const changed: DepChange[] = Object.keys(current)
    .sort()
    .filter((pkg) => prev.versions[pkg] !== current[pkg])
    .map((pkg) => ({ pkg, from: typeof prev.versions[pkg] === 'string' ? prev.versions[pkg]! : null, to: current[pkg]! }));
  const reported: Id[] = [];
  if (changed.length === 0) return { changed, reported };

  const byPkg = new Map(changed.map((c) => [c.pkg, c]));
  for (const e of index.entries()) {
    // 同一记忆只报第一条不满足的适用范围（服务端按记忆去重）
    for (const a of e.appliesTo) {
      const c = byPkg.get(a.pkg);
      if (!c || satisfies(c.to, a.range)) continue;
      enqueue('event', { type: 'version-mismatch', memoryId: e.id, payload: { pkg: c.pkg, from: c.from, to: c.to, range: a.range, reason: 'upgrade' } }, binding.profile.name);
      reported.push(e.id);
      break;
    }
  }
  return { changed, reported };
}
