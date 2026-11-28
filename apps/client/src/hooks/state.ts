import type { Id, RecallRecord } from '@matriarch/shared/types';
import type { ToolRun } from '@matriarch/shared/session-judge';
import { homePath } from '../config/home';
import { readJson, safeName, writeJson } from '../local/fs';

export interface SessionState {
  recalls: RecallRecord[];
  runs: ToolRun[];
  injectedIds: Id[];
  /** 已提示过 capture 的命令（每会话每命令只提示一次）。 */
  hinted: string[];
  /** 上次入队的报告指纹，相同则不重复入队。 */
  lastReport: string;
}

const MAX_RUNS = 200;
export const emptyState = (): SessionState => ({ recalls: [], runs: [], injectedIds: [], hinted: [], lastReport: '' });

const fileFor = (sessionKey: string) => homePath('sessions', `${safeName(sessionKey)}.json`);

export function loadState(sessionKey: string): SessionState {
  const raw = readJson<Partial<SessionState> | null>(fileFor(sessionKey), null);
  if (!raw || typeof raw !== 'object') return emptyState();
  const arr = <T>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : []);
  return {
    recalls: arr(raw.recalls),
    runs: arr(raw.runs),
    injectedIds: arr(raw.injectedIds),
    hinted: arr(raw.hinted),
    lastReport: typeof raw.lastReport === 'string' ? raw.lastReport : '',
  };
}

export function saveState(sessionKey: string, s: SessionState): void {
  writeJson(fileFor(sessionKey), { ...s, runs: s.runs.slice(-MAX_RUNS) });
}
