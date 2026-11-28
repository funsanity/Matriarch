import { useEffect, useState } from 'react';
import { Link, ReadSessions, useT, type ReadEntry } from '@matriarch/shared/ui';
import { errorText, qs } from '../api';
import { useLocal } from '../app';

/** 读取记录：我和我的 Agent 按会话的召回时间线。 */
export function Reads() {
  const s = useLocal();
  const t = useT();
  const members = [...(s.me ? [s.me] : []), ...s.ownedAgents];
  const [memberId, setMemberId] = useState(s.ownedAgents[0]?.id ?? s.me?.id ?? '');
  const [data, setData] = useState<{ reads: ReadEntry[]; titles: Record<string, string> } | null>(null);
  useEffect(() => {
    if (!memberId) { setData({ reads: [], titles: {} }); return; }
    setData(null);
    s.client.server.get(`/reads${qs({ member: memberId })}`).then((r) => setData({ reads: r.reads, titles: r.titles ?? {} })).catch((e) => { s.notify(errorText(e), 'danger'); setData({ reads: [], titles: {} }); });
  }, [memberId]);
  return (
    <>
      <div className="mx-page-head">
        <h1 className="mx-page-title">{t('reads.title')}</h1>
        <span className="mx-spacer" />
        <label className="mx-inline-field">{t('reads.member')}
          <select className="mx-select" value={memberId} onChange={(e) => setMemberId(e.target.value)}>
            {members.map((m) => <option key={m.id} value={m.id}>{m.id === s.me?.id ? `${m.name}（${t('reads.me')}）` : `🤖 ${m.name}`}</option>)}
          </select>
        </label>
      </div>
      {data === null ? <p className="mx-muted">{t('common.loading')}</p> : <ReadSessions reads={data.reads} titles={data.titles} link={(id, title) => <Link to={`/project?id=${id}`}>{title}</Link>} />}
    </>
  );
}
