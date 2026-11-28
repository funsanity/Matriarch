import type { MemoryBody, Triggers } from '@matriarch/shared/types';
import { useT } from '@matriarch/shared/ui';

/** 可对比的记忆内容（版本快照、抽查卡片的前后内容）。 */
export interface ContentSnap {
  title?: string;
  summary?: string;
  body?: Partial<MemoryBody>;
  triggers?: Partial<Triggers>;
  version?: number;
}

const BODY_KEYS: (keyof MemoryBody)[] = ['problem', 'cause', 'attempts', 'solution', 'verification', 'limits'];
const TRIGGER_KEYS: (keyof Triggers)[] = ['files', 'errorSignatures', 'keywords'];
const TRIGGER_LABEL: Record<keyof Triggers, string> = { files: 'detail.files', errorSignatures: 'detail.errors', keywords: 'detail.keywords' };

/** 逐字段比较两份内容，返回有差异的字段（标签键、前、后）。 */
export function changedFields(a: ContentSnap | null, b: ContentSnap | null): { key: string; label: string; before: string; after: string }[] {
  const rows: { key: string; label: string; before: string; after: string }[] = [];
  const push = (key: string, label: string, x: unknown, y: unknown) => {
    const before = Array.isArray(x) ? x.join('、') : String(x ?? '');
    const after = Array.isArray(y) ? y.join('、') : String(y ?? '');
    if (before !== after) rows.push({ key, label, before, after });
  };
  push('title', 'mem.fieldTitle', a?.title, b?.title);
  push('summary', 'mem.fieldSummary', a?.summary, b?.summary);
  for (const k of BODY_KEYS) push(`body.${k}`, `body.${k}`, a?.body?.[k], b?.body?.[k]);
  for (const k of TRIGGER_KEYS) push(`triggers.${k}`, TRIGGER_LABEL[k], a?.triggers?.[k], b?.triggers?.[k]);
  return rows;
}

/** 前后对比：只列出有差异的字段，左旧右新。 */
export function FieldDiff({ before, after, beforeLabel, afterLabel }: { before: ContentSnap | null; after: ContentSnap | null; beforeLabel?: string; afterLabel?: string }) {
  const t = useT();
  const rows = changedFields(before, after);
  if (rows.length === 0) return <p className="mx-muted">{t('spot.noDiff')}</p>;
  return (
    <div className="mx-table-wrap">
      <table className="mx-table mx-diff">
        <thead>
          <tr><th style={{ width: '7rem' }} /><th>{beforeLabel ?? t('spot.before')}</th><th>{afterLabel ?? t('spot.after')}</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <th scope="row">{t(r.label)}</th>
              <td className="mx-diff-old"><span className="mx-pre">{r.before}</span></td>
              <td className="mx-diff-new"><span className="mx-pre">{r.after}</span></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
