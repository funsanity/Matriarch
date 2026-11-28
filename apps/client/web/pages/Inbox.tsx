import { useEffect, useState } from 'react';
import { Badge, EmptyState, Link, useRoute, useT } from '@matriarch/shared/ui';
import { errorText, qs } from '../api';
import { useLocal } from '../app';

interface InboxItem { id: string; kind: string; payload: any; createdAt: string }
const when = (iso: string) => iso.replace('T', ' ').slice(5, 16);
/** 通知 payload 来自服务端，字段可能缺失或类型不符，一律容错为字符串。 */
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const PREVIEW = 60;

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
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggle = (id: string) => setExpanded((x) => {
    const next = new Set(x);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const openAdmin = async (to: string) => {
    try {
      const r = await s.client.local.post<{ url: string }>('/handoff', { to });
      window.open(r.url, '_blank', 'noopener');
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  /** 未知的角色 / 动作直接显示原值。 */
  const label = (key: string, raw: string) => {
    const v = t(key);
    return v === key ? raw : v;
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
    const close = <button type="button" className="mx-btn mx-btn-sm mx-btn-ghost" onClick={() => act(n.id, 'dismiss')}>{t('common.close')}</button>;
    const memoryLink = typeof p.memoryId === 'string' && p.memoryId ? <Link to={`/project?id=${encodeURIComponent(p.memoryId)}`}>{str(p.title) || p.memoryId}</Link> : str(p.title) && <b>{str(p.title)}</b>;
    if (n.kind === 'promoted') {
      return (
        <>
          <div className="mx-inbox-main">
            <Badge tone="success">{t('inbox.kind.promoted')}</Badge>
            {memoryLink}
            {str(p.fromTitle) && <p className="mx-muted">{t('inbox.promotedFrom', { from: str(p.fromTitle) })}</p>}
          </div>
          <div className="mx-inbox-actions">{close}</div>
        </>
      );
    }
    if (n.kind === 'overturned') {
      const role = str(p.role);
      const action = str(p.action);
      return (
        <>
          <div className="mx-inbox-main">
            <Badge tone="warning">{t('inbox.kind.overturned')}</Badge>
            {memoryLink}
            <p className="mx-muted">{t('inbox.overturnedLine', { role: label(`inbox.role.${role}`, role), action: label(`inbox.action.${action}`, action) })}</p>
            {str(p.note) && <p className="mx-muted">{t('inbox.overturnedNote', { note: str(p.note) })}</p>}
          </div>
          <div className="mx-inbox-actions">{close}</div>
        </>
      );
    }
    if (n.kind === 'weekly-brief') {
      const summary = str(p.summary);
      const long = summary.length > PREVIEW;
      const open = expanded.has(n.id);
      const briefId = str(p.briefId);
      return (
        <>
          <div className="mx-inbox-main">
            <Badge tone="primary">{t('inbox.kind.weekly-brief')}</Badge>
            {str(p.week) && <b>{t('inbox.briefWeek', { week: str(p.week) })}</b>}
            {summary && <p className="mx-muted mx-inbox-brief">{open || !long ? summary : `${summary.slice(0, PREVIEW)}…`}</p>}
          </div>
          <div className="mx-inbox-actions">
            {long && <button type="button" className="mx-btn mx-btn-sm" onClick={() => toggle(n.id)}>{open ? t('inbox.collapse') : t('inbox.expand')}</button>}
            {briefId && <button type="button" className="mx-btn mx-btn-sm" disabled={s.offline} onClick={() => openAdmin(`/briefs/${encodeURIComponent(briefId)}`)}>{t('inbox.openInAdmin')} ↗</button>}
            {close}
          </div>
        </>
      );
    }
    return (
      <>
        <div className="mx-inbox-main">
          <Badge>{t(`inbox.kind.${n.kind}`)}</Badge>
          {memoryLink}
        </div>
        <div className="mx-inbox-actions">{close}</div>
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
