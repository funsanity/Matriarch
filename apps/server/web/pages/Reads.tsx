import { useEffect, useState } from 'react';
import { ReadSessions, useT, type ReadEntry } from '@matriarch/shared/ui';
import { qs } from '../api';
import { errorText, useSession } from '../app';
import { Link } from '../router';

/** Agent 读取记录：按会话时间线，标出召回理由与"查到未读""读了未反馈"。 */
export function Reads() {
  const s = useSession();
  const t = useT();
  const [members, setMembers] = useState<{ id: string; name: string; kind: string }[]>([{ id: s.me.id, name: s.me.name, kind: s.me.kind }, ...s.ownedAgents]);
  const [memberId, setMemberId] = useState(s.ownedAgents[0]?.id ?? s.me.id);
  const [data, setData] = useState<{ reads: ReadEntry[]; titles: Record<string, string> } | null>(null);

  useEffect(() => {
    if (s.can('admin.members')) s.api.get('/members').then((r) => setMembers(r.members)).catch(() => {});
  }, []);
  useEffect(() => {
    setData(null);
    s.api.get(`/reads${qs({ member: memberId })}`).then((r) => setData({ reads: r.reads, titles: r.titles ?? {} })).catch((e) => { s.notify(errorText(e), 'danger'); setData({ reads: [], titles: {} }); });
  }, [memberId]);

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
      {data === null ? <p className="mx-muted">{t('common.loading')}</p> : <ReadSessions reads={data.reads} titles={data.titles} link={(id, title) => <Link to={`/memories?id=${id}`}>{title}</Link>} />}
    </>
  );
}
