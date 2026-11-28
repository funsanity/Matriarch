import { useEffect, useState } from 'react';
import type { EventType } from '@matriarch/shared/types';
import { Badge, Chips, DataTable, EmptyState, useT } from '@matriarch/shared/ui';
import { qs } from '../api';
import { errorText, useSession } from '../app';
import { Link } from '../router';

type Action = 'approve' | 'reject' | 'dismiss' | 'recycle';
interface Ev { id: string; type: EventType; memoryId: string | null; memoryTitle: string | null; payload: any; status: 'open' | 'resolved'; resolution: string | null; createdAt: string }

const TYPES: EventType[] = ['pending-approval', 'possible-duplicate', 'evidence-invalid', 'version-mismatch', 'missed-recall', 'pipeline-failed', 'review-suggestion', 'pit-recurred', 'mirror-failed'];
const TONE: Record<EventType, 'warning' | 'primary' | 'danger' | 'neutral'> = {
  'pending-approval': 'warning', 'possible-duplicate': 'primary', 'evidence-invalid': 'danger', 'version-mismatch': 'danger', 'missed-recall': 'warning', 'pipeline-failed': 'neutral', 'review-suggestion': 'primary', 'pit-recurred': 'danger', 'mirror-failed': 'neutral',
};
const actionsFor = (e: Ev): Action[] => (e.type === 'pending-approval' ? ['approve', 'reject', 'dismiss'] : e.memoryId ? ['dismiss', 'recycle'] : ['dismiss']);
const fmt = (iso: string) => iso.replace('T', ' ').slice(0, 16);

function payloadHint(e: Ev): string {
  const p = e.payload ?? {};
  return String(p.reason ?? p.errorText ?? p.message ?? p.path ?? p.similarTitle ?? '').slice(0, 160);
}

/** 待处理事件：按类型筛选，单条与批量处理。 */
export function Events() {
  const s = useSession();
  const t = useT();
  const [type, setType] = useState('');
  const [open, setOpen] = useState('1');
  const [events, setEvents] = useState<Ev[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const load = () => {
    s.api.get<{ events: Ev[] }>(`/events${qs({ project: s.projectId, type, open })}`).then((r) => { setEvents(r.events); setPicked(new Set()); })
      .catch((e) => { s.notify(errorText(e), 'danger'); setEvents([]); });
  };
  useEffect(load, [s.projectId, type, open]);

  const resolve = async (ids: string[], action: Action) => {
    setBusy(true);
    let failed = 0;
    for (const id of ids) {
      try {
        await s.api.post(`/events/${id}/resolve`, { action });
      } catch {
        failed += 1;
      }
    }
    setBusy(false);
    s.notify(failed ? `${ids.length - failed}/${ids.length}` : t('mem.done'), failed ? 'danger' : 'success');
    load();
  };
  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const pickedEvents = (events ?? []).filter((e) => picked.has(e.id));
  const common = (['approve', 'reject', 'dismiss', 'recycle'] as Action[]).filter((a) => pickedEvents.length > 0 && pickedEvents.every((e) => actionsFor(e).includes(a)));
  const counts = new Map<string, number>();
  for (const e of events ?? []) counts.set(e.type, (counts.get(e.type) ?? 0) + 1);

  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('ev.title')}</h1></div>
      <div className="mx-panel mx-filters">
        <Chips value={type} onChange={(v) => setType(v as string)} options={[{ value: '', label: t('common.all') }, ...TYPES.map((x) => ({ value: x, label: t(`ev.type.${x}`), count: type ? undefined : counts.get(x) }))]} />
        <Chips value={open} onChange={(v) => setOpen(v as string)} options={[{ value: '1', label: t('ev.open') }, { value: '0', label: t('ev.resolved') }]} />
      </div>
      {pickedEvents.length > 0 && (
        <div className="mx-batch-bar">
          <span>{t('ev.selected', { n: pickedEvents.length })}</span>
          {common.map((a) => <button key={a} type="button" className={`mx-btn mx-btn-sm${a === 'approve' ? ' mx-btn-primary' : a === 'recycle' ? ' mx-btn-danger' : ''}`} disabled={busy} onClick={() => resolve(pickedEvents.map((e) => e.id), a)}>{t('ev.batch')}：{t(`ev.action.${a}`)}</button>)}
        </div>
      )}
      {events === null ? <p className="mx-muted">{t('common.loading')}</p> : (
        <DataTable<Ev>
          rows={events}
          rowKey={(e) => e.id}
          empty={<EmptyState title={t('ev.empty')} />}
          columns={[
            ...(open === '1' ? [{ key: 'pick', header: <input type="checkbox" aria-label="all" checked={picked.size > 0 && picked.size === events.length} onChange={(e) => setPicked(e.target.checked ? new Set(events.map((x) => x.id)) : new Set())} />, width: '36px', render: (e: Ev) => <input type="checkbox" aria-label={e.id} checked={picked.has(e.id)} onChange={() => toggle(e.id)} /> }] : []),
            { key: 'type', header: t('ev.typeCol'), render: (e) => <Badge tone={TONE[e.type]}>{t(`ev.type.${e.type}`)}</Badge> },
            { key: 'memory', header: t('ev.memory'), render: (e) => <div>{e.memoryId ? <Link to={`/memories?id=${e.memoryId}`}>{e.memoryTitle ?? e.memoryId}</Link> : '—'}{payloadHint(e) && <div className="mx-muted">{payloadHint(e)}</div>}</div> },
            { key: 'time', header: t('ev.time'), render: (e) => <span className="mx-muted">{fmt(e.createdAt)}</span> },
            { key: 'actions', header: t('ev.actions'), align: 'right', render: (e) => e.status === 'open'
              ? <div className="mx-row-actions">{actionsFor(e).map((a) => <button key={a} type="button" className={`mx-btn mx-btn-sm${a === 'approve' ? ' mx-btn-primary' : a === 'recycle' ? ' mx-btn-danger' : ''}`} disabled={busy} onClick={() => resolve([e.id], a)}>{t(`ev.action.${a}`)}</button>)}</div>
              : <span className="mx-muted">{e.resolution}</span> },
          ]}
        />
      )}
    </>
  );
}
