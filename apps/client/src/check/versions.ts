import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Memory } from '@matriarch/shared/types';

export interface VersionCheck {
  status: 'ok' | 'mismatch' | 'unknown';
  details: string[];
}

function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 实际版本：node_modules 中安装的版本优先，否则从声明（^1.2.3 等）取出版本号。 */
function installedVersion(repoRoot: string, pkg: string, declared: string): string | null {
  const installed = readJson(join(repoRoot, 'node_modules', pkg, 'package.json'))?.version;
  if (typeof installed === 'string') return installed;
  const m = /(\d+\.\d+\.\d+(?:-[\w.]+)?)/.exec(declared) ?? /(\d+\.\d+)/.exec(declared);
  if (!m) return null;
  return m[1]!.split('.').length === 2 ? `${m[1]}.0` : m[1]!;
}

/** 一期只读仓库根的 package.json（dependencies + devDependencies）。 */
export function checkVersions(repoRoot: string, m: Memory): VersionCheck {
  if (m.appliesTo.length === 0) return { status: 'ok', details: [] };
  const pkgJson = readJson(join(repoRoot, 'package.json'));
  if (!pkgJson || typeof pkgJson !== 'object') return { status: 'unknown', details: ['仓库根没有可读的 package.json'] };
  const deps: Record<string, string> = { ...(pkgJson.devDependencies ?? {}), ...(pkgJson.dependencies ?? {}) };
  const details: string[] = [];
  let mismatch = false;
  let known = 0;
  for (const a of m.appliesTo) {
    const declared = deps[a.pkg];
    if (typeof declared !== 'string') {
      details.push(`${a.pkg}：本仓库未依赖`);
      continue;
    }
    const v = installedVersion(repoRoot, a.pkg, declared);
    if (!v) {
      details.push(`${a.pkg}：无法确定版本（${declared}）`);
      continue;
    }
    known++;
    let ok = false;
    try {
      ok = Bun.semver.satisfies(v, a.range);
    } catch {
      ok = false;
    }
    if (!ok) {
      mismatch = true;
      details.unshift(`${a.pkg}：本仓库 ${v}，记忆适用 ${a.range}`);
    }
  }
  if (mismatch) return { status: 'mismatch', details };
  return { status: known > 0 ? 'ok' : 'unknown', details };
}
