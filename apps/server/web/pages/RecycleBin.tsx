import { useEffect, useState } from 'react';
import { ConfirmButton, DataTable, EmptyState, useT } from '@matriarch/shared/ui';
import { qs } from '../api';
import { errorText, useSession } from '../app';

interface Row { id: string; projectId: string; title: string; deletedAt: string; autoPurgeAt?: string | null }

const when = (iso: string) => iso.replace('T', ' ').slice(0, 16);

/** 回收站：恢复；清空仅人类；超过保留天数由服务端自动彻底删除。 */
export function RecycleBin() {
  const s = useSession();
  const t = useT();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [retentionDays, setRetentionDays] = useState<number | null>(null);
  const [mirrorWarning, setMirrorWarning] = useState<string[] | null>(null);
  const load = () => s.api.get<{ memories: Row[]; retentionDays?: number }>('/recycle').then((r) => { setRows(r.memories); setRetentionDays(r.retentionDays ?? null); }).catch((e) => { s.notify(errorText(e), 'danger'); setRows([]); });
  useEffect(() => { load(); }, []);
  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      s.notify(t('mem.done'));
      load();
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  return (
    <>
      <div className="mx-page-head">
        <h1 className="mx-page-title">{t('recycle.title')}</h1>
        <span className="mx-spacer" />
        {s.can('recycle.purge') ? (
          rows && rows.length > 0 && <ConfirmButton onConfirm={() => act(async () => {
            const r = await s.api.post<{ purged: number; mirrorWarning?: { projects: string[] } }>(`/recycle/purge${qs({ project: s.projectId })}`);
            setMirrorWarning(r?.mirrorWarning?.projects ?? null);
          })}>{t('recycle.purge')}</ConfirmButton>
        ) : <span className="mx-muted">{t('recycle.humanOnly')}</span>}
      </div>
      {retentionDays !== null && (
        <p className="mx-muted">{retentionDays > 0 ? t('recycle.retention', { days: retentionDays }) : t('recycle.retentionOff')}</p>
      )}
      {mirrorWarning && (
        <div className="mx-banner mx-tone-warning" role="alert">
          <span>⚠️ {t('recycle.mirrorWarning', { projects: mirrorWarning.join(', ') })}</span>
          <button type="button" className="mx-btn mx-btn-ghost mx-btn-sm" onClick={() => setMirrorWarning(null)}>×</button>
        </div>
      )}
      {rows === null ? <p className="mx-muted">{t('common.loading')}</p> : (
        <DataTable<Row>
          rows={rows}
          rowKey={(r) => r.id}
          empty={<EmptyState title={t('recycle.empty')} />}
          columns={[
            { key: 'title', header: t('rank.memory') },
            { key: 'project', header: t('top.project'), render: (r) => s.projects.find((p) => p.id === r.projectId)?.name ?? r.projectId },
            { key: 'deletedAt', header: t('recycle.deletedAt'), render: (r) => <span className="mx-muted">{r.deletedAt && when(r.deletedAt)}</span> },
            ...(retentionDays ? [{ key: 'autoPurgeAt', header: t('recycle.autoPurgeAt'), render: (r: Row) => <span className="mx-muted">{r.autoPurgeAt ? when(r.autoPurgeAt) : t('recycle.withProject')}</span> }] : []),
            { key: 'restore', header: '', align: 'right', render: (r) => <button type="button" className="mx-btn mx-btn-sm" onClick={() => act(() => s.api.post(`/memories/${r.id}/restore`))}>{t('mem.restore')}</button> },
          ]}
        />
      )}
    </>
  );
}
