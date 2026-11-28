import { useEffect, useState, type ReactNode } from 'react';
import { useT } from '../i18n';

/** 两次点击确认的按钮（危险操作），4 秒内未确认自动复原。 */
export function ConfirmButton({ onConfirm, children, tone = 'danger', disabled }: {
  onConfirm(): void | Promise<void>;
  children: ReactNode;
  tone?: 'danger' | 'primary';
  disabled?: boolean;
}) {
  const t = useT();
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [armed]);
  const click = async () => {
    if (!armed) return setArmed(true);
    setArmed(false);
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
    }
  };
  return (
    <button type="button" className={`mx-btn mx-btn-${tone}${armed ? ' is-armed' : ''}`} disabled={disabled || busy} onClick={click}>
      {armed ? <>{t('common.confirm')}{children}？</> : children}
    </button>
  );
}
