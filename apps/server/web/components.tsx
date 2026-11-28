import { useEffect, useRef, type ReactNode } from 'react';
import { useT } from '@matriarch/shared/ui';

/** 模态对话框（原生 dialog 语义，Esc 关闭）。 */
export function Dialog({ title, children, onClose, footer }: { title: ReactNode; children: ReactNode; onClose(): void; footer?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    ref.current?.querySelector<HTMLElement>('select, input, button')?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="mx-modal-back" onClick={onClose}>
      <div ref={ref} className="mx-modal" role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : undefined} onClick={(e) => e.stopPropagation()}>
        <h3 className="mx-modal-title">{title}</h3>
        <div className="mx-modal-body">{children}</div>
        {footer && <div className="mx-modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

/** 删除并迁移：未选择迁移目标时不能确认。 */
export function MigrateDialog({ name, options, onConfirm, onClose, value, onChange }: {
  name: string;
  options: { id: string; name: string }[];
  value: string;
  onChange(v: string): void;
  onConfirm(): void;
  onClose(): void;
}) {
  const t = useT();
  return (
    <Dialog
      title={t('type.deleteTitle', { name })}
      onClose={onClose}
      footer={<>
        <button type="button" className="mx-btn" onClick={onClose}>{t('common.cancel')}</button>
        <button type="button" className="mx-btn mx-btn-danger" disabled={!value} onClick={onConfirm}>{t('common.confirmDelete')}</button>
      </>}
    >
      <div className="mx-field">
        <label htmlFor="mx-migrate">{t('type.migrateTo')}</label>
        <select id="mx-migrate" className="mx-select" value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">{t('type.choose')}</option>
          {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
        <span className="mx-muted">{t('type.migrateHint')}</span>
      </div>
    </Dialog>
  );
}

export function Field({ label, children, hint, required, htmlFor }: { label: ReactNode; children: ReactNode; hint?: ReactNode; required?: boolean; htmlFor?: string }) {
  return (
    <div className={`mx-field${required ? ' is-required' : ''}`}>
      <label htmlFor={htmlFor}>{label}</label>
      {children}
      {hint && <span className="mx-muted">{hint}</span>}
    </div>
  );
}

/** 开关（checkbox 语义）。 */
export function Toggle({ checked, onChange, label }: { checked: boolean; onChange(v: boolean): void; label: string }) {
  return (
    <label className="mx-toggle">
      <input type="checkbox" checked={checked} aria-label={label} onChange={(e) => onChange(e.target.checked)} />
      <span className="mx-toggle-track" aria-hidden="true"><span className="mx-toggle-thumb" /></span>
    </label>
  );
}
