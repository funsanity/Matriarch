import { useEffect, useState } from 'react';
import { DataTable, useT } from '@matriarch/shared/ui';
import { qs } from '../api';
import { errorText, useSession } from '../app';
import { MigrateDialog } from '../components';

interface Lang { id: string; name: string }

/** 编程语言：新增、改名；删除时选择迁移目标。 */
export function Languages() {
  const s = useSession();
  const t = useT();
  const [rows, setRows] = useState<Lang[] | null>(null);
  const [del, setDel] = useState<Lang | null>(null);
  const [target, setTarget] = useState('');
  const [name, setName] = useState('');
  const load = () => s.api.get<{ languages: Lang[] }>('/languages').then((r) => setRows(r.languages)).catch(() => setRows([]));
  useEffect(() => { load(); }, []);
  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      s.notify(t('common.saved'));
      load();
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('lang.title')}</h1></div>
      {rows && (
        <DataTable<Lang>
          rows={rows}
          rowKey={(x) => x.id}
          columns={[
            { key: 'name', header: t('common.name'), render: (x) => <input className="mx-input" defaultValue={x.name} aria-label={x.name} onBlur={(e) => e.target.value.trim() && e.target.value !== x.name && act(() => s.api.patch(`/languages/${x.id}`, { name: e.target.value.trim() }))} /> },
            { key: 'actions', header: '', align: 'right', width: '120px', render: (x) => <button type="button" className="mx-btn mx-btn-sm mx-btn-danger" onClick={() => { setDel(x); setTarget(''); }}>{t('common.delete')}</button> },
          ]}
        />
      )}
      <section className="mx-panel mx-inline-form">
        <input className="mx-input" placeholder={t('lang.new')} value={name} onChange={(e) => setName(e.target.value)} aria-label={t('lang.new')} />
        <button type="button" className="mx-btn mx-btn-primary" disabled={!name.trim()} onClick={() => act(() => s.api.post('/languages', { name: name.trim() })).then(() => setName(''))}>{t('common.add')}</button>
      </section>
      {del && (
        <MigrateDialog
          name={del.name}
          options={(rows ?? []).filter((x) => x.id !== del.id)}
          value={target}
          onChange={setTarget}
          onClose={() => setDel(null)}
          onConfirm={() => { const id = del.id; setDel(null); act(() => s.api.del(`/languages/${id}${qs({ migrateTo: target })}`)); }}
        />
      )}
    </>
  );
}
