import { useEffect, useState } from 'react';
import { Badge, EmptyState, Link, useRoute, useT } from '@matriarch/shared/ui';
import { errorText, qs } from '../api';
import { useLocal } from '../app';

interface InboxItem { id: string; kind: string; payload: any; createdAt: string }
const when = (iso: string) => iso.replace('T', ' ').slice(5, 16);

/** 消息中心：退回的候选可存为个人记忆（纯本机），会话提醒一键去创建。 */
export function Inbox() {
  const s = useLocal();
  const t = useT();
  const { navigate } = useRoute();
  const [items, setItems] = useState<InboxItem[] | null>(null);
  const load = () => s.client.local.get<{ items: InboxItem[] }>('/inbox').then((r) => { setItems(r.items); s.refreshInbox(); }).catch((e) => { s.notify(errorText(e), 'danger'); setItems([]); });
  useEffect(() => { load(); }, []);

  const act = async (id: string, action: 'save' | 'dismiss') => {
    try {
      await s.client.local.post(`/inbox/${id}/${action}`);
      if (action === 'save') s.notify(t('cap.result.personal'));
      load();
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  const sync = async () => {
    try {
      await s.client.local.post('/sync');
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
    load();
  };

  const render = (n: InboxItem) => {
    const p = n.payload ?? {};
    if (n.kind === 'returned-to-author') {
      return (
        <>
          <div className="mx-inbox-main">
            <Badge tone="warning">{t('inbox.returned', { score: p.score ?? 0 })}</Badge>
            <b>{p.candidate?.title ?? ''}</b>
            {p.comments && <p className="mx-muted">{p.comments}</p>}
          </div>
          <div className="mx-inbox-actions">
            {p.candidate && <button type="button" className="mx-btn mx-btn-sm mx-btn-primary" onClick={() => act(n.id, 'save')}>{t('inbox.saveAsPersonal')}</button>}
            <button type="button" className="mx-btn mx-btn-sm mx-btn-ghost" onClick={() => act(n.id, 'dismiss')}>{t('inbox.dismiss')}</button>
          </div>
        </>
      );
    }
    if (n.kind === 'capture-reminder') {
      return (
        <>
          <div className="mx-inbox-main">
            <Badge tone="primary">{t('inbox.reminder')}</Badge>
            {p.summary && <p className="mx-muted">{p.summary}</p>}
          </div>
          <div className="mx-inbox-actions">
            <button type="button" className="mx-btn mx-btn-sm mx-btn-primary" onClick={() => navigate(`/capture${qs({ session: p.sessionKey })}`)}>{t('inbox.goCapture')}</button>
            <button type="button" className="mx-btn mx-btn-sm mx-btn-ghost" onClick={() => act(n.id, 'dismiss')}>{t('inbox.dismiss')}</button>
          </div>
        </>
      );
    }
    return (
      <>
        <div className="mx-inbox-main">
          <Badge>{t(`inbox.kind.${n.kind}`)}</Badge>
          {p.memoryId ? <Link to={`/project?id=${p.memoryId}`}>{p.title ?? p.memoryId}</Link> : p.title && <b>{p.title}</b>}
        </div>
        <div className="mx-inbox-actions">
          <button type="button" className="mx-btn mx-btn-sm mx-btn-ghost" onClick={() => act(n.id, 'dismiss')}>{t('common.close')}</button>
        </div>
      </>
    );
  };

  return (
    <>
      <div className="mx-page-head">
        <h1 className="mx-page-title">{t('inbox.title')}</h1>
        <span className="mx-spacer" />
        <button type="button" className="mx-btn mx-btn-sm" disabled={s.offline} onClick={sync}>{t('inbox.refresh')}</button>
      </div>
      {items === null ? <p className="mx-muted">{t('common.loading')}</p> : items.length === 0 ? <EmptyState title={t('inbox.empty')} /> : (
        <ul className="mx-inbox">
          {items.map((n) => <li key={n.id} className="mx-panel mx-inbox-item"><span className="mx-muted mx-inbox-time">{when(n.createdAt)}</span>{render(n)}</li>)}
        </ul>
      )}
    </>
  );
}
