import { KEY_LINE } from '@matriarch/shared/triggers';

const MIN_LEN = 12;
const MIN_CLAUSE = 6;
const MAX_QUERIES = 5;
const IDENT = /[\w.-]+\/[\w./-]+|\b\w+\.(ts|tsx|js|py|go|rs|java|json|yml|yaml|sql)\b|\b[a-z]+[A-Z]\w*\b|\b\w+_\w+\b/g;

/**
 * 确定性查询拆分：第一条恒为去首尾空白的原文；其后依次为分句（≤2）、报错行（≤1）、标识符合成（≤1），去重，最多 5 条。
 * 「.」只在后接空白或结尾时当作句号，避免切碎文件名与小数。
 */
export function splitQuery(text: string): string[] {
  const full = text.trim();
  if ([...full].length < MIN_LEN) return [full];
  const out: string[] = [full];
  const add = (s: string, cap: number, taken: { n: number }) => {
    const t = s.trim();
    if (taken.n >= cap || [...t].length < MIN_CLAUSE || out.includes(t)) return;
    out.push(t);
    taken.n += 1;
  };

  const clauses = full.split(/[\n。？！；?!;]|\.(?=\s|$)/).map((x) => x.trim()).filter(Boolean);
  const c = { n: 0 };
  for (const cl of clauses) add(cl, 2, c);

  const keyLine = clauses.find((l) => KEY_LINE.test(l));
  if (keyLine) add(keyLine.split(/[，,、]/).find((x) => KEY_LINE.test(x)) ?? keyLine, 1, { n: 0 });

  const idents = [...new Set(full.match(IDENT) ?? [])];
  if (idents.length > 0) add(idents.join(' '), 1, { n: 0 });
  return out.slice(0, MAX_QUERIES);
}
