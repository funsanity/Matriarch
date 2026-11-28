import { readClaudeExcerpt, listClaudeSessions } from './sessions-claude';
import { listCodexSessions, readCodexExcerpt } from './sessions-codex';
import type { SessionRef } from './excerpt';

export { claudeProjectDirName } from './sessions-claude';
export { EXCERPT_MAX_BYTES, type SessionRef } from './excerpt';

/** 该仓库的会话（Claude + Codex），最近的在前。只读。 */
export function listSessions(repoRoot: string): SessionRef[] {
  return [...listClaudeSessions(repoRoot), ...listCodexSessions(repoRoot)].sort((a, b) => b.at.localeCompare(a.at));
}

export function readSessionExcerpt(ref: SessionRef): string {
  return ref.tool === 'claude' ? readClaudeExcerpt(ref.path) : readCodexExcerpt(ref.path);
}
