import { useEffect, useState } from 'react';
import type { ApprovalMode, MemoryType } from '@matriarch/shared/types';
import { Badge, DataTable, useT } from '@matriarch/shared/ui';
import { qs } from '../api';
import { errorText, useSession } from '../app';
import { Field, MigrateDialog } from '../components';

const APPROVALS: ApprovalMode[] = ['human', 'approver', 'auto'];

/** 记忆类型：门槛（默认 85）、批准方式、过期天数；删除时选择迁移目标。 */
export function Types() {
  const s = useSession();
  const t = useT();
  const [rows, setRows] = useState<MemoryType[] | null>(null);
  const [del, setDel] = useState<MemoryType | null>(null);
  const [target, setTarget] = useState('');
  const [form, setForm] = useState({ name: '', threshold: 85, approval: 'approver' as ApprovalMode, expireDays: '' });
  const load = () => s.api.get<{ types: MemoryType[] }>('/types').then((r) => setRows(r.types)).catch(() => setRows([]));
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
  const patch = (x: MemoryType, p: Partial<MemoryType>) => act(() => s.api.patch(`/types/${x.id}`, p));
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('type.title')}</h1></div>
      {rows && (
        <DataTable<MemoryType>
          rows={rows}
          rowKey={(x) => x.id}
          columns={[
            { key: 'name', header: t('common.name'), render: (x) => <><b>{x.name}</b>{x.builtin && <> <Badge tone="primary">{t('proj.builtin')}</Badge></>}{x.personal && <> <Badge>{t('type.personal')}</Badge></>}</> },
            { key: 'threshold', header: t('type.threshold'), render: (x) => <input className="mx-input mx-input-num" type="number" min={0} max={100} defaultValue={x.threshold} aria-label={`${x.name} ${t('type.threshold')}`} onBlur={(e) => Number(e.target.value) !== x.threshold && patch(x, { threshold: Number(e.target.value) })} /> },
            { key: 'approval', header: t('type.approval'), render: (x) => (
              <select className="mx-select mx-select-sm" value={x.approval} aria-label={`${x.name} ${t('type.approval')}`} onChange={(e) => patch(x, { approval: e.target.value as ApprovalMode })}>
                {APPROVALS.map((a) => <option key={a} value={a}>{t(`type.approval.${a}`)}</option>)}
              </select>
            ) },
            { key: 'expire', header: t('type.expireDays'), render: (x) => <input className="mx-input mx-input-num" type="number" min={1} placeholder={t('type.never')} defaultValue={x.expireDays ?? ''} aria-label={`${x.name} ${t('type.expireDays')}`} onBlur={(e) => { const v = e.target.value ? Number(e.target.value) : null; if (v !== x.expireDays) patch(x, { expireDays: v }); }} /> },
            { key: 'actions', header: '', align: 'right', render: (x) => (!x.builtin ? <button type="button" className="mx-btn mx-btn-sm mx-btn-danger" onClick={() => { setDel(x); setTarget(''); }}>{t('common.delete')}</button> : null) },
          ]}
        />
      )}
      <section className="mx-panel">
        <h3 className="mx-panel-title">{t('type.new')}</h3>
        <div className="mx-form-grid">
          <Field label={t('common.name')} required><input className="mx-input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
          <Field label={t('type.threshold')}><input className="mx-input" type="number" min={0} max={100} value={form.threshold} onChange={(e) => setForm({ ...form, threshold: Number(e.target.value) })} /></Field>
          <Field label={t('type.approval')}>
            <select className="mx-select" value={form.approval} onChange={(e) => setForm({ ...form, approval: e.target.value as ApprovalMode })}>{APPROVALS.map((a) => <option key={a} value={a}>{t(`type.approval.${a}`)}</option>)}</select>
          </Field>
          <Field label={t('type.expireDays')}><input className="mx-input" type="number" min={1} placeholder={t('type.never')} value={form.expireDays} onChange={(e) => setForm({ ...form, expireDays: e.target.value })} /></Field>
        </div>
        <button type="button" className="mx-btn mx-btn-primary" disabled={!form.name.trim()} onClick={() => act(() => s.api.post('/types', { name: form.name, threshold: form.threshold, approval: form.approval, expireDays: form.expireDays ? Number(form.expireDays) : null })).then(() => setForm({ name: '', threshold: 85, approval: 'approver', expireDays: '' }))}>{t('common.add')}</button>
      </section>
      {del && (
        <MigrateDialog
          name={del.name}
          options={(rows ?? []).filter((x) => x.id !== del.id && !x.personal)}
          value={target}
          onChange={setTarget}
          onClose={() => setDel(null)}
          onConfirm={() => { const id = del.id; setDel(null); act(() => s.api.del(`/types/${id}${qs({ migrateTo: target })}`)); }}
        />
      )}
    </>
  );
}
