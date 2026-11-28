import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { monotonicFactory } from 'ulid';
import type { Evidence, MemoryBody } from '@matriarch/shared/types';
import { homePath } from '../config/home';
import { safeName } from '../local/fs';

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
