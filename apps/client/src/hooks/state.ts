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
  /** 前几条提示词（漏召回上报的任务描述）。 */
  prompts: string[];
  /** 本会话改过的文件（仓库相对路径）。 */
  files: string[];
}

const MAX_RUNS = 200;
export const MAX_PROMPTS = 3;
export const PROMPT_MAX_CHARS = 500;
export const MAX_FILES = 20;
export const emptyState = (): SessionState => ({ recalls: [], runs: [], injectedIds: [], hinted: [], lastReport: '', prompts: [], files: [] });

/** 记录提示词：只留前 MAX_PROMPTS 条，各截到 PROMPT_MAX_CHARS 字。 */
export function notePrompt(s: SessionState, text: string): void {
  const t = text.trim();
  if (t && s.prompts.length < MAX_PROMPTS) s.prompts.push([...t].slice(0, PROMPT_MAX_CHARS).join(''));
}

/** 记录改过的文件（仓库相对路径，去重，最多 MAX_FILES 个）。 */
export function noteFiles(s: SessionState, repoPaths: string[]): void {
  for (const p of repoPaths) {
    if (s.files.length >= MAX_FILES) return;
    if (!s.files.includes(p)) s.files.push(p);
  }
}

/** 漏召回上报附带的会话上下文。 */
export const sessionContext = (s: SessionState): { task: string; files: string[] } => ({ task: s.prompts.join('\n'), files: [...s.files] });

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
    prompts: arr<unknown>(raw.prompts).filter((x): x is string => typeof x === 'string'),
    files: arr<unknown>(raw.files).filter((x): x is string => typeof x === 'string'),
  };
}

export function saveState(sessionKey: string, s: SessionState): void {
  writeJson(fileFor(sessionKey), { ...s, runs: s.runs.slice(-MAX_RUNS) });
}
