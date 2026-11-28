import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { monotonicFactory } from 'ulid';
import type { Evidence, Id, MemoryBody, Notification } from '@matriarch/shared/types';
import type { Api } from '../api/client';
import { capDiff, collectDiff } from '../capture/git';
import { homePath } from '../config/home';
import { safeName } from '../local/fs';
import { normalizeEvidence, splitLines } from '@matriarch/shared/portable';

export interface PersonalInput {
  title: string;
  summary: string;
  body: MemoryBody;
  evidence: Evidence[];
}

export interface PersonalMemory extends PersonalInput {
  id: string;
  file: string;
  createdAt: string;
}

const ulid = monotonicFactory();
const dirFor = (project: string) => homePath('personal', safeName(project));

const SECTIONS: [keyof MemoryBody, string][] = [
  ['problem', '问题'], ['cause', '原因'], ['attempts', '尝试过'], ['solution', '解决办法'], ['verification', '验证'], ['limits', '限制'],
];

function render(m: PersonalMemory): string {
  const meta = { id: m.id, title: m.title, summary: m.summary, createdAt: m.createdAt, evidence: m.evidence, body: m.body };
  const sections = SECTIONS.filter(([k]) => m.body[k]?.trim()).map(([k, label]) => `## ${label}\n\n${m.body[k].trim()}\n`);
  return `---\n${JSON.stringify(meta, null, 2)}\n---\n\n# ${m.title}\n\n${m.summary}\n\n${sections.join('\n')}`;
}

function parse(file: string, text: string): PersonalMemory | null {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) return null;
  try {
    const meta = JSON.parse(m[1]!);
    if (typeof meta.title !== 'string') return null;
    return { id: meta.id, file, title: meta.title, summary: meta.summary ?? '', createdAt: meta.createdAt ?? '', evidence: meta.evidence ?? [], body: meta.body };
  } catch {
    return null;
  }
}

const EVIDENCE_FILE_MAX = 200 * 1024;

export type ShareResult =
  | { kind: 'not-worth'; reason: string }
  | { kind: 'returned'; score: number; comments: string }
  | { kind: 'pending'; memoryId: Id }
  | { kind: 'active'; memoryId: Id };

export function codeError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export const emptyBody = (): MemoryBody => ({ problem: '', cause: '', attempts: '', solution: '', verification: '', limits: '' });

/** 个人记忆：只存在本机 MATRIARCH_HOME/personal/<project>/<ulid>.md，不发任何网络请求。 */
export const PersonalStore = {
  save(project: string, input: PersonalInput): PersonalMemory {
    const id = ulid();
    const file = join(dirFor(project), `${id}.md`);
    const m: PersonalMemory = { ...input, body: { ...emptyBody(), ...input.body }, id, file, createdAt: new Date().toISOString() };
    mkdirSync(dirFor(project), { recursive: true });
    writeFileSync(file, render(m));
    return m;
  },

  list(project: string): PersonalMemory[] {
    const dir = dirFor(project);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith('.md'))
      .sort()
      .reverse()
      .flatMap((f) => {
        try {
          const p = parse(join(dir, f), readFileSync(join(dir, f), 'utf8'));
          return p ? [p] : [];
        } catch {
          return [];
        }
      });
  },

  read(file: string): PersonalMemory | null {
    try {
      return parse(file, readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  },

  /**
   * 共享个人记忆：重新附上证据文件当前内容（及关联提交的 diff），走 /drafts → /share。
   * 证据文件不存在 → 抛 EVIDENCE_MISSING。
   */
  async share(project: string, file: string, ctx: { repoRoot: string; api: Api; projectId: Id }): Promise<ShareResult> {
    if (!resolve(file).startsWith(dirFor(project))) throw codeError('NOT_FOUND', '不是本项目的个人记忆');
    const read = PersonalStore.read(file);
    if (!read) throw codeError('NOT_FOUND', '个人记忆不存在或已损坏');
    const m = { ...read, evidence: normalizeEvidence(read.evidence) }; // Windows 上写的 src\a.ts 统一为 src/a.ts
    const missing = m.evidence.filter((e) => {
      const abs = resolve(ctx.repoRoot, e.path);
      const rel = relative(ctx.repoRoot, abs);
      return rel.startsWith('..') || isAbsolute(rel) || !existsSync(abs);
    });
    if (missing.length) throw codeError('EVIDENCE_MISSING', `证据文件不存在：${missing.map((e) => e.path).join('、')}`);
    const diffs: string[] = [];
    for (const e of m.evidence) {
      const abs = resolve(ctx.repoRoot, e.path);
      if (statSync(abs).size <= EVIDENCE_FILE_MAX) {
        const lines = splitLines(readFileSync(abs, 'utf8'));
        diffs.push(`diff --git a/${e.path} b/${e.path}\n--- a/${e.path}\n+++ b/${e.path}\n@@ -0,0 +1,${lines.length} @@ 当前内容\n${lines.map((l) => `+${l}`).join('\n')}\n`);
      }
      if (e.commit) diffs.push(collectDiff(ctx.repoRoot, { kind: 'commit', sha: e.commit }).diff);
    }
    const summary = [m.title, m.summary, ...SECTIONS.filter(([k]) => m.body[k]?.trim()).map(([k, label]) => `${label}：${m.body[k]}`)].join('\n');
    const { draft } = await ctx.api.post<{ draft: { id: Id; worth: boolean; reasonIfNot?: string } }>('/drafts', {
      projectId: ctx.projectId, source: { kind: 'cli', ref: '' }, tool: null, diff: capDiff(diffs.join('')), agentSummary: summary,
    });
    if (!draft.worth) return { kind: 'not-worth', reason: draft.reasonIfNot ?? '' };
    return ctx.api.post<ShareResult>(`/drafts/${draft.id}/share`, { edits: { title: m.title, summary: m.summary || m.title, body: m.body, evidence: m.evidence } });
  },

  /** 子串检索（中文 1–2 字也可）。 */
  search(project: string, text: string, limit = 5): PersonalMemory[] {
    const ts = text.toLowerCase().split(/\s+/).filter(Boolean);
    if (ts.length === 0) return [];
    return PersonalStore.list(project)
      .map((m) => {
        const hay = [m.title, m.summary, ...Object.values(m.body ?? {})].join('\n').toLowerCase();
        return { m, n: ts.filter((t) => hay.includes(t)).length };
      })
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n)
      .slice(0, limit)
      .map((x) => x.m);
  },
};

/** 把"审查未通过、退回作者"的候选一键存为个人记忆。 */
export function saveReturnedAsPersonal(project: string, n: Pick<Notification, 'kind' | 'payload'>): PersonalMemory {
  const c = n.payload?.candidate;
  if (n.kind !== 'returned-to-author' || !c || typeof c.title !== 'string') throw codeError('VALIDATION', '这条消息不是退回的候选');
  return PersonalStore.save(project, {
    title: c.title,
    summary: typeof c.summary === 'string' ? c.summary : '',
    body: { ...emptyBody(), ...(c.body ?? {}) },
    evidence: Array.isArray(c.evidence) ? c.evidence : [],
  });
}
