import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { toPosixPath } from '@matriarch/shared/portable';
import type { Memory } from '@matriarch/shared/types';
import { gitOut, mainBranchOf } from './git';

export const PENDING_MERGE_DAYS = 14;
const SHA = /^[0-9a-f]{7,40}$/i;

export interface EvidenceCheck {
  status: 'ok' | 'pending-merge' | 'invalid';
  missing: string[];
}

function inside(repoRoot: string, p: string): string | null {
  const abs = resolve(repoRoot, toPosixPath(p));
  const rel = relative(repoRoot, abs);
  return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? null : abs;
}

/**
 * 证据是否已进入主分支：有来源提交时看它是否为主分支祖先；
 * 没有提交信息时看该路径是否出现在主分支历史中（出现过 = 合并后又被删除）。
 */
function onMain(repoRoot: string, path: string, commit: string | undefined, mainBranch: string | null): boolean {
  if (!mainBranch) return false;
  if (commit && SHA.test(commit)) return gitOut(repoRoot, ['merge-base', '--is-ancestor', commit, mainBranch]) !== null;
  return !!gitOut(repoRoot, ['log', '-1', '--format=%H', mainBranch, '--', path]);
}

/**
 * 核对证据文件：都存在 → ok；有缺失且来源提交不在主分支、创建不足 14 天 → pending-merge（可能还没合并）；否则 invalid。
 */
export function checkEvidence(repoRoot: string, m: Memory, mainBranch?: string): EvidenceCheck {
  const missing = m.evidence.filter((e) => {
    const abs = inside(repoRoot, e.path);
    return !abs || !existsSync(abs);
  });
  if (missing.length === 0) return { status: 'ok', missing: [] };
  const paths = missing.map((e) => e.path);
  const ageDays = (Date.now() - Date.parse(m.createdAt)) / 86400_000;
  const branch = mainBranch ?? mainBranchOf(repoRoot);
  const fallback = SHA.test(m.source.ref) ? m.source.ref : undefined;
  const allUnmerged = missing.every((e) => !onMain(repoRoot, e.path, e.commit ?? fallback, branch));
  const escaped = missing.some((e) => !inside(repoRoot, e.path));
  if (!escaped && allUnmerged && ageDays < PENDING_MERGE_DAYS) return { status: 'pending-merge', missing: paths };
  return { status: 'invalid', missing: paths };
}
