import type { RecallEntry, Triggers } from '../src/types';

let n = 0;
export function entryWith(t: Partial<Triggers>, extra: Partial<RecallEntry> = {}): RecallEntry {
  n += 1;
  return {
    id: `m${n}`,
    projectId: 'p1',
    version: 1,
    title: `记忆 ${n}`,
    summary: '摘要',
    typeId: 't1',
    triggers: { files: [], errorSignatures: [], keywords: [], ...t },
    appliesTo: [],
    likes: 0,
    quality: 0,
    ...extra,
  };
}
