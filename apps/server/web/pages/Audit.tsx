import { useEffect, useState } from 'react';
import { Badge, DataTable, useT } from '@matriarch/shared/ui';
import { qs } from '../api';
import { errorText, useSession } from '../app';
import { Link } from '../router';

interface Entry { id: string; at: string; actor: { kind: string; memberId?: string; role?: string }; action: string; target: string; undoneAt: string | null }
const UNDOABLE = new Set(['approve', 'auto-activate', 'delete', 'reject']);

/** 审计日志：支持的操作可撤销。 */
export function Audit() {
  const s = useSession();
  const t = useT();
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const load = () => s.api.get<{ entries: Entry[] }>(`/audit${qs({ limit: 200 })}`).then((r) => setEntries(r.entries)).catch((e) => { s.notify(errorText(e), 'danger'); setEntries([]); });
  useEffect(() => {
    load();
    s.api.get('/members').then((r) => setNames(Object.fromEntries(r.members.map((m: any) => [m.id, m.name])))).catch(() => {});
  }, []);
  const undo = async (e: Entry) => {
    try {
      await s.api.post(`/memories/${e.target}/undo/${e.id}`);
      s.notify(t('mem.done'));
      load();
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  const actor = (a: Entry['actor']) => (a.kind === 'system-ai' ? `${t('audit.actor.system-ai')} · ${a.role ?? ''}` : names[a.memberId ?? ''] ?? a.memberId ?? a.kind);
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('audit.title')}</h1></div>
      {entries === null ? <p className="mx-muted">{t('common.loading')}</p> : (
        <DataTable<Entry>
          rows={entries}
          rowKey={(e) => e.id}
          columns={[
            { key: 'at', header: t('audit.time'), render: (e) => <span className="mx-muted">{e.at.replace('T', ' ').slice(0, 19)}</span> },
            { key: 'actor', header: t('audit.actor'), render: (e) => <>{e.actor.kind === 'agent' && '🤖 '}{actor(e.actor)}</> },
            { key: 'action', header: t('audit.action'), render: (e) => <Badge tone={e.action === 'delete' ? 'danger' : e.action.includes('approve') || e.action === 'auto-activate' ? 'success' : 'neutral'}>{e.action}</Badge> },
            { key: 'target', header: t('audit.target'), render: (e) => (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(e.target) ? <Link to={`/memories?id=${e.target}`}><code>{e.target.slice(-8)}</code></Link> : <code>{e.target}</code>) },
            { key: 'undo', header: '', align: 'right', render: (e) => (e.undoneAt ? <span className="mx-muted">{t('audit.undone')}</span> : UNDOABLE.has(e.action) ? <button type="button" className="mx-btn mx-btn-sm" onClick={() => undo(e)}>{t('audit.undo')}</button> : null) },
          ]}
        />
      )}
    </>
  );
}
