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

/** 版本是否满足范围（范围写错时视为不满足，不抛错）。 */
export function satisfies(version: string, range: string): boolean {
  const r = range.trim();
  // Bun.semver 把无法解析的范围当作 "*"（全部满足），会掩盖升级；没有数字的范围只接受 * / x
  if (!/\d/.test(r) && !/^[*xX]$/.test(r)) return false;
  try {
    return Bun.semver.satisfies(version, range);
  } catch {
    return false;
  }
}

/** 仓库根 package.json 声明的依赖：dependencies + devDependencies；Cocos Creator 3.x 工程的 creator.version 记为 cocos-creator。 */
function declaredDeps(pkgJson: any): Record<string, string> {
  const deps: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...(pkgJson.devDependencies ?? {}), ...(pkgJson.dependencies ?? {}) })) if (typeof v === 'string') deps[k] = v;
  const creator = pkgJson.creator?.version;
  if (typeof creator === 'string' && !deps['cocos-creator']) deps['cocos-creator'] = creator;
  return deps;
}

/** 仓库当前依赖的实际版本（无法确定版本的依赖不列出）。 */
export function installedVersions(repoRoot: string): Record<string, string> {
  const pkgJson = readJson(join(repoRoot, 'package.json'));
  if (!pkgJson || typeof pkgJson !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [pkg, declared] of Object.entries(declaredDeps(pkgJson))) {
    const v = installedVersion(repoRoot, pkg, declared);
    if (v) out[pkg] = v;
  }
  return out;
}

/** 只读仓库根的 package.json（dependencies + devDependencies，以及 Cocos 的 creator.version）。 */
export function checkVersions(repoRoot: string, m: Memory): VersionCheck {
  if (m.appliesTo.length === 0) return { status: 'ok', details: [] };
  const pkgJson = readJson(join(repoRoot, 'package.json'));
  if (!pkgJson || typeof pkgJson !== 'object') return { status: 'unknown', details: ['仓库根没有可读的 package.json'] };
  const deps = declaredDeps(pkgJson);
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
    if (!satisfies(v, a.range)) {
      mismatch = true;
      details.unshift(`${a.pkg}：本仓库 ${v}，记忆适用 ${a.range}`);
    }
  }
  if (mismatch) return { status: 'mismatch', details };
  return { status: known > 0 ? 'ok' : 'unknown', details };
}
