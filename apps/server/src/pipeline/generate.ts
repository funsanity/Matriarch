import type { Database } from 'bun:sqlite';
import type { z } from 'zod';
import type { Id, Member, Memory } from '@matriarch/shared/types';
import { hunkHashes } from '@matriarch/shared/fingerprint';
import { normalizeError } from '@matriarch/shared/triggers';
import type { AppDeps } from '../app';
import { listLanguages } from '../catalog/languages';
import { getTypeByName, listTypes } from '../catalog/types';
import { newId } from '../db';
import { getMemory } from '../memories/store';
import { callJson } from '../models/json';
import { ModelNotConfiguredError, ModelOutputError } from '../models/types';
import { raiseEvent } from '../events/service';
import { search } from '../search/search';
import { assertAiAllowed } from '../settings/ai-guard';
import { buildGenerateUser, GENERATE_SCHEMA, GENERATE_SYSTEM, GenerateOutput } from './prompts';
import { splitDiff, truncateForModel, type CaptureInput } from './truncate';

export type { CaptureInput };

export type Candidate = Omit<Memory, 'id' | 'status' | 'version' | 'review' | 'approvedBy' | 'createdAt' | 'updatedAt' | 'expiresAt' | 'mergedInto'>;

export interface Draft {
  id: Id;
  authorId: Id;
  projectId: Id;
  worth: boolean;
  reasonIfNot?: string;
  candidate?: Candidate;
  similar: { id: Id; title: string; suggestThread: boolean }[];
  truncated: boolean;
}

export const DRAFT_TTL_MS = 24 * 3600_000;

export function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^[ab]\//, '');
}

const LANGUAGE_ALIASES: Record<string, string> = { ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', py: 'python', cs: 'c#', csharp: 'c#' };

function langKey(name: string): string {
  const k = name.trim().toLowerCase();
  return LANGUAGE_ALIASES[k] ?? k;
}

function uniq<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

function findSimilar(db: Database, author: Member, projectId: Id, c: Candidate): Draft['similar'] {
  const text = [c.title, c.summary, ...c.triggers.keywords].join(' ');
  const hits = search(db, { member: author, projectId, text, limit: 5 });
  const mySigs = c.triggers.errorSignatures.map(normalizeError).filter(Boolean);
  return hits.slice(0, 3).map((h) => {
    const m = getMemory(db, h.entry.id)!;
    const sharesFile = m.triggers.files.some((f) => c.triggers.files.includes(normalizePath(f)));
    const sharesError = m.triggers.errorSignatures.map(normalizeError).some((s) => s && mySigs.some((x) => x.includes(s) || s.includes(x)));
    return { id: m.id, title: m.title, suggestThread: sharesFile || sharesError };
  });
}

/** 把模型输出落成候选：剔除无据证据、无据报错特征与版本，映射类型/语言。 */
export function buildCandidate(db: Database, author: Member, input: CaptureInput, out: Extract<z.output<typeof GenerateOutput>, { worth: true }>): Candidate | { reject: string } {
  const diffFiles = new Set(splitDiff(input.diff).map((f) => normalizePath(f.path)).filter(Boolean));
  const context = [input.session, input.errorText, input.agentSummary, ...(input.commitMessages ?? [])].filter(Boolean).join('\n');
  const evidence = out.evidence
    .map((e) => ({ ...e, path: normalizePath(e.path) }))
    .filter((e) => e.path && (diffFiles.has(e.path) || context.includes(e.path)));
  if (evidence.length === 0) return { reject: 'NO_EVIDENCE' };
  // 逐行规范化：normalizeError 对整段只保留含 error/失败 的关键行，会丢掉单独一行的错误码
  const normContext = context.split('\n').map((l) => normalizeError(l)).join('\n');
  const errorSignatures = uniq(out.triggers.errorSignatures.map((s) => s.trim()).filter((s) => s && normContext.includes(normalizeError(s))));
  const allText = `${input.diff}\n${context}`;
  const appliesTo = out.appliesTo.filter((a) => a.pkg.trim() && allText.includes(a.pkg.trim()));
  const types = listTypes(db).filter((t) => !t.personal);
  const type = types.find((t) => t.name === out.type.trim()) ?? getTypeByName(db, '项目知识') ?? types[0]!;
  const langs = listLanguages(db);
  const languageIds = uniq(out.languages.flatMap((n) => langs.filter((l) => langKey(l.name) === langKey(n)).map((l) => l.id)));
  return {
    projectId: input.projectId,
    typeId: type.id,
    languageIds,
    tags: uniq(out.tags.map((t) => t.trim()).filter(Boolean)).slice(0, 10),
    title: out.title,
    summary: out.summary,
    body: out.body,
    triggers: { files: uniq(evidence.map((e) => e.path)), errorSignatures, keywords: uniq(out.triggers.keywords.map((k) => k.trim()).filter(Boolean)).slice(0, 12) },
    appliesTo,
    authorId: author.id,
    tool: input.tool,
    source: input.source,
    evidence,
    threadId: null,
    // 起草的检查规则原样带上；校验与自检在共享时进行（不通过则丢弃并写进审查意见）
    checkRule: (out.checkRule ?? null) as Candidate['checkRule'],
  };
}

/** 生成草稿并保存 24 小时（供预览、共享或丢弃）。 */
export async function generateDraft(deps: AppDeps, author: Member, raw: CaptureInput): Promise<Draft> {
  const { db } = deps;
  const now = deps.now();
  assertAiAllowed(db, { kind: 'system-ai', role: 'generator' }, 'generate', now);
  if (!deps.models) throw new ModelNotConfiguredError('generator');
  const { input, truncated } = truncateForModel(raw);
  const typeNames = listTypes(db).filter((t) => !t.personal).map((t) => t.name);
  const languageNames = listLanguages(db).map((l) => l.name);
  let out: z.infer<typeof GenerateOutput>;
  try {
    out = await callJson(
      deps.models.get('generator'),
      { system: GENERATE_SYSTEM, user: buildGenerateUser(input, typeNames, languageNames), schema: GENERATE_SCHEMA },
      GenerateOutput,
    );
  } catch (err) {
    if (err instanceof ModelOutputError) {
      raiseEvent(db, { type: 'pipeline-failed', projectId: input.projectId, payload: { stage: 'generate', authorId: author.id, message: err.message } }, now);
    }
    throw err;
  }
  const draft: Draft = { id: newId(), authorId: author.id, projectId: input.projectId, worth: false, similar: [], truncated };
  if (!out.worth) {
    draft.reasonIfNot = out.reasonIfNot || '不值得记录';
  } else {
    const c = buildCandidate(db, author, input, out);
    if ('reject' in c) draft.reasonIfNot = c.reject;
    else {
      draft.worth = true;
      draft.candidate = c;
      draft.similar = findSimilar(db, author, input.projectId, c);
    }
  }
  // 只保存能共享的草稿；会话原文只用于生成，不落库（审查也不看会话）
  if (draft.worth) {
    const { session: _session, ...kept } = input;
    db.run('insert into drafts(id, author_id, project_id, payload, created_at, expires_at) values (?, ?, ?, ?, ?, ?)', [
      draft.id,
      author.id,
      draft.projectId,
      JSON.stringify({ draft, input: kept, hunks: hunkHashes(raw.diff) }),
      now.toISOString(),
      new Date(now.getTime() + DRAFT_TTL_MS).toISOString(),
    ]);
  }
  purgeExpiredDrafts(db, now);
  return draft;
}

/** 删除过期草稿（生成时与每小时各执行一次）。 */
export function purgeExpiredDrafts(db: Database, now: Date): void {
  db.run('delete from drafts where expires_at < ?', [now.toISOString()]);
}

/** 读取未过期草稿（含截断后的输入，供审查使用）。 */
export interface StoredDraft {
  draft: Draft;
  input: CaptureInput;
  /** 原始（未截断）diff 的 hunk 指纹，共享通过后写入 hunk_hashes。 */
  hunks: string[];
  /** 草稿生成时间（由过期时间倒推；不入库）。 */
  createdAt?: string;
}

export function deleteDraft(db: Database, id: Id): void {
  db.run('delete from drafts where id = ?', [id]);
}

export function loadDraft(db: Database, id: Id, now: Date): StoredDraft | null {
  const row = db.query('select payload, expires_at from drafts where id = ?').get(id) as { payload: string; expires_at: string } | null;
  if (!row || row.expires_at < now.toISOString()) return null;
  const stored = JSON.parse(row.payload) as StoredDraft;
  return { ...stored, hunks: stored.hunks ?? [], createdAt: new Date(Date.parse(row.expires_at) - DRAFT_TTL_MS).toISOString() };
}
