import { useMemo, type ReactNode } from 'react';
import { useT } from '../i18n';
import { Badge } from './Badge';
import { EmptyState } from './EmptyState';

export interface ReadEntry {
  id: string;
  sessionKey: string;
  tool: string;
  at: string;
  kind: 'search' | 'get' | 'inject' | 'feedback' | 'favorites';
  query?: string;
  memoryIds: string[];
  reason?: string;
}

const KIND_TONE: Record<ReadEntry['kind'], 'primary' | 'success' | 'neutral' | 'warning'> = { inject: 'primary', search: 'neutral', get: 'success', feedback: 'warning', favorites: 'neutral' };

/** 会话内标记：查到未读（search/inject 返回但没 get）、读了未反馈（get 了没 feedback）。 */
export function sessionMarks(reads: ReadEntry[]): { foundNotRead: Set<string>; readNoFeedback: Set<string> } {
  const found = new Set<string>();
  const read = new Set<string>();
  const fed = new Set<string>();
  for (const r of reads) {
    const target = r.kind === 'get' ? read : r.kind === 'feedback' ? fed : r.kind === 'search' || r.kind === 'inject' ? found : null;
    for (const id of r.memoryIds) target?.add(id);
  }
  return { foundNotRead: new Set([...found].filter((x) => !read.has(x))), readNoFeedback: new Set([...read].filter((x) => !fed.has(x))) };
}

const time = (iso: string) => iso.replace('T', ' ').slice(5, 16);

/** 按会话分组的读取时间线：显示召回理由，标出"查到未读""读了未反馈"。 */
export function ReadSessions({ reads, titles, link }: { reads: ReadEntry[]; titles: Record<string, string>; link(id: string, title: string): ReactNode }) {
  const t = useT();
  const sessions = useMemo(() => {
    const by = new Map<string, ReadEntry[]>();
    for (const r of reads) by.set(r.sessionKey, [...(by.get(r.sessionKey) ?? []), r]);
    return [...by.entries()]
      .map(([key, rs]) => ({ key, reads: [...rs].sort((a, b) => a.at.localeCompare(b.at)), marks: sessionMarks(rs) }))
      .sort((a, b) => b.reads.at(-1)!.at.localeCompare(a.reads.at(-1)!.at));
  }, [reads]);
  if (sessions.length === 0) return <EmptyState title={t('reads.empty')} />;
  return (
    <>
      {sessions.map((sess) => (
        <section key={sess.key} className="mx-panel mx-session">
          <h3 className="mx-panel-title">
            {t('reads.session')} <code>{sess.key.slice(0, 18)}</code>
            <span className="mx-muted">{sess.reads[0]!.tool} · {time(sess.reads[0]!.at)} – {time(sess.reads.at(-1)!.at)}</span>
            <span className="mx-spacer" />
            {sess.marks.foundNotRead.size > 0 && <Badge tone="warning">{t('reads.foundNotRead')} {sess.marks.foundNotRead.size}</Badge>}
            {sess.marks.readNoFeedback.size > 0 && <Badge tone="neutral">{t('reads.readNoFeedback')} {sess.marks.readNoFeedback.size}</Badge>}
          </h3>
          <ol className="mx-read-timeline">
            {sess.reads.map((r) => (
              <li key={r.id}>
                <span className="mx-read-time">{time(r.at).slice(6)}</span>
                <Badge tone={KIND_TONE[r.kind]}>{t(`reads.kind.${r.kind}`)}</Badge>
                <div className="mx-read-body">
                  {r.reason && <span className="mx-reason">{r.reason}</span>}
                  {r.query && <span className="mx-muted">“{r.query}”</span>}
                  <div className="mx-read-mems">
                    {r.memoryIds.map((id) => (
                      <span key={id} className="mx-read-mem">
                        {link(id, titles[id] ?? id)}
                        {(r.kind === 'search' || r.kind === 'inject') && sess.marks.foundNotRead.has(id) && <Badge tone="warning">{t('reads.foundNotRead')}</Badge>}
                        {r.kind === 'get' && sess.marks.readNoFeedback.has(id) && <Badge>{t('reads.readNoFeedback')}</Badge>}
                      </span>
                    ))}
                  </div>
                </div>
              </li>
            ))}
          </ol>
        </section>
      ))}
    </>
  );
}
