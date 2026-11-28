import { useEffect, useMemo, useState } from 'react';
import { Badge, EmptyState, useT } from '@matriarch/shared/ui';
import { qs } from '../api';
import { errorText, useSession } from '../app';
import { Link } from '../router';

interface Read { id: string; memberId: string; sessionKey: string; tool: string; at: string; kind: 'search' | 'get' | 'inject' | 'feedback' | 'favorites'; query?: string; memoryIds: string[]; reason?: string; recallKind?: string }

const KIND_TONE: Record<Read['kind'], 'primary' | 'success' | 'neutral' | 'warning'> = { inject: 'primary', search: 'neutral', get: 'success', feedback: 'warning', favorites: 'neutral' };

/** 会话内标记：查到未读（search/inject 返回但没 get）、读了未反馈（get 了没 feedback）。 */
export function sessionMarks(reads: Read[]): { foundNotRead: Set<string>; readNoFeedback: Set<string> } {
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

/** Agent 读取记录：按会话时间线，标出召回理由与"查到未读""读了未反馈"。 */
export function Reads() {
  const s = useSession();
  const t = useT();
  const [members, setMembers] = useState<{ id: string; name: string; kind: string }[]>([{ id: s.me.id, name: s.me.name, kind: s.me.kind }, ...s.ownedAgents]);
  const [memberId, setMemberId] = useState(s.ownedAgents[0]?.id ?? s.me.id);
  const [data, setData] = useState<{ reads: Read[]; titles: Record<string, string> } | null>(null);

  useEffect(() => {
    if (s.can('admin.members')) s.api.get('/members').then((r) => setMembers(r.members)).catch(() => {});
  }, []);
  useEffect(() => {
    setData(null);
    s.api.get(`/reads${qs({ member: memberId })}`).then((r) => setData({ reads: r.reads, titles: r.titles ?? {} })).catch((e) => { s.notify(errorText(e), 'danger'); setData({ reads: [], titles: {} }); });
  }, [memberId]);

  const sessions = useMemo(() => {
    const by = new Map<string, Read[]>();
    for (const r of data?.reads ?? []) by.set(r.sessionKey, [...(by.get(r.sessionKey) ?? []), r]);
    return [...by.entries()]
      .map(([key, rs]) => ({ key, reads: rs.sort((a, b) => a.at.localeCompare(b.at)), marks: sessionMarks(rs) }))
      .sort((a, b) => b.reads.at(-1)!.at.localeCompare(a.reads.at(-1)!.at));
  }, [data]);

  const title = (id: string) => data?.titles[id] ?? id;
  return (
    <>
      <div className="mx-page-head">
        <h1 className="mx-page-title">{t('reads.title')}</h1>
        <span className="mx-spacer" />
        <label className="mx-inline-field">{t('reads.member')}
          <select className="mx-select" value={memberId} onChange={(e) => setMemberId(e.target.value)}>
            {members.map((m) => <option key={m.id} value={m.id}>{m.id === s.me.id ? `${m.name}（${t('reads.me')}）` : m.kind === 'agent' ? `🤖 ${m.name}` : m.name}</option>)}
          </select>
        </label>
      </div>
      {data === null ? <p className="mx-muted">{t('common.loading')}</p> : sessions.length === 0 ? <EmptyState title={t('reads.empty')} /> : sessions.map((sess) => (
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
                        <Link to={`/memories?id=${id}`}>{title(id)}</Link>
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
