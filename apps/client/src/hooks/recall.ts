import { basename, extname } from 'node:path';
import type { Id, RecallEntry, RecallRecord } from '@matriarch/shared/types';
import { matchErrors, matchFiles, toRepoPath } from '@matriarch/shared/triggers';
import type { Binding } from '../config/binding';
import type { RecallIndex } from '../local/recall-index';
import { searchOffline, strictTerm } from '../local/sync';
import type { SessionState } from './state';

export type InternalEvent =
  | { kind: 'session-start' }
  | { kind: 'prompt'; text: string }
  | { kind: 'pre-edit'; paths: string[] }
  | { kind: 'post-tool'; output: string; /** 三期：刚改过的文件（绝对路径），用于检查规则 */ paths?: string[] }
  | { kind: 'session-end' };

interface Candidate {
  id: Id;
  score: number;
  record: RecallRecord;
}

/** 提示词里出现了记忆的关键词或相关文件名（适合没有空格的中文长句）。 */
function promptMatches(text: string, entries: RecallEntry[]): Candidate[] {
  const hay = text.toLowerCase();
  const out: Candidate[] = [];
  const at = new Date().toISOString();
  for (const e of entries) {
    const words = [...e.triggers.keywords, ...e.triggers.files.map((f) => basename(f, extname(f))).filter((w) => !w.includes('*'))];
    const hit = words.find((w) => strictTerm(w.trim().toLowerCase())?.(hay));
    if (hit) out.push({ id: e.id, score: 1 + e.quality, record: { memoryId: e.id, kind: 'prompt', reason: `提示词提到「${hit}」`, at } });
  }
  return out;
}

/** 按事件找出要注入的记忆；受每次注入上限、每会话上限约束，同一记忆每会话只注入一次。 */
export function recallFor(event: InternalEvent, ctx: { binding: Binding; state: SessionState; index: RecallIndex }): RecallRecord[] {
  const { state, index, binding } = ctx;
  const entries = index.entries();
  const at = new Date().toISOString();
  const left = Math.min(index.budget.perInjectMax, index.budget.perSessionMax - state.injectedIds.length);
  if (left <= 0 || entries.length === 0) return [];
  let cands: Candidate[] = [];
  switch (event.kind) {
    case 'session-start': {
      const favs = new Set(index.favoriteIds);
      cands = entries.filter((e) => favs.has(e.id)).map((e) => ({ id: e.id, score: 1 + e.quality, record: { memoryId: e.id, kind: 'session-start', reason: '收藏', at } }));
      break;
    }
    case 'prompt': {
      const favs = new Set(index.favoriteIds);
      const byId = new Map<Id, Candidate>();
      for (const c of promptMatches(event.text, entries)) byId.set(c.id, c);
      for (const h of searchOffline(binding.project, event.text, 10, { strict: true })) {
        if (!byId.has(h.entry.id)) byId.set(h.entry.id, { id: h.entry.id, score: h.score, record: { memoryId: h.entry.id, kind: 'prompt', reason: h.reason.replace(/^离线·/, ''), at } });
      }
      cands = [...byId.values()].map((c) => (favs.has(c.id) ? { ...c, score: c.score * 1.3 } : c));
      break;
    }
    case 'pre-edit': {
      for (const abs of event.paths) {
        const rel = toRepoPath(abs, binding.repoRoot);
        if (!rel) continue;
        for (const { entry } of matchFiles(rel, entries)) {
          cands.push({ id: entry.id, score: 1 + entry.quality, record: { memoryId: entry.id, kind: 'pre-edit', reason: `你正在改 ${rel}`, at } });
        }
      }
      break;
    }
    case 'post-tool': {
      for (const { entry, signature } of matchErrors(event.output, entries)) {
        cands.push({ id: entry.id, score: 2 + entry.quality, record: { memoryId: entry.id, kind: 'on-error', reason: `这个错误团队遇到过：${signature.slice(0, 120)}`, at } });
      }
      break;
    }
    case 'session-end':
      return [];
  }
  const injected = new Set(state.injectedIds);
  const seen = new Set<Id>();
  return cands
    .filter((c) => !injected.has(c.id) && !seen.has(c.id) && (seen.add(c.id), true))
    .sort((a, b) => b.score - a.score)
    .slice(0, left)
    .map((c) => c.record);
}

/** 每条一行：[Matriarch] 《标题》— 摘要（召回理由：…）用 get_memory <id> 查看全文 */
export function formatInjection(records: RecallRecord[], entries: RecallEntry[]): string {
  const byId = new Map(entries.map((e) => [e.id, e]));
  return records
    .map((r) => {
      const e = byId.get(r.memoryId);
      return e ? `[Matriarch] 《${e.title}》— ${e.summary}（召回理由：${r.reason}）用 get_memory ${e.id} 查看全文` : '';
    })
    .filter(Boolean)
    .join('\n');
}
