import { useEffect, useState } from 'react';
import type { Recipient } from '@matriarch/shared/types';
import { Chips, DataTable, useT } from '@matriarch/shared/ui';
import { errorText, useSession } from '../app';
import { Toggle } from '../components';

interface Row { enabled: boolean; recipients: Recipient[] }
const RECIPIENTS: Recipient[] = ['author', 'favoriters', 'maintainers', 'admins'];

/** 通知：每类事件一行（启用 + 接收者多选），修改即保存。 */
export function Notifications() {
  const s = useSession();
  const t = useT();
  const [config, setConfig] = useState<Record<string, Row> | null>(null);
  useEffect(() => {
    s.api.get<{ config: Record<string, Row> }>('/notification-config').then((r) => setConfig(r.config)).catch((e) => s.notify(errorText(e), 'danger'));
  }, []);
  const update = async (kind: string, row: Row) => {
    const prev = config;
    setConfig({ ...config!, [kind]: row });
    try {
      const r = await s.api.put<{ config: Record<string, Row> }>('/notification-config', { [kind]: row });
      if (r?.config) setConfig(r.config);
    } catch (err) {
      setConfig(prev);
      s.notify(errorText(err), 'danger');
    }
  };
  if (!config) return <p className="mx-muted">{t('common.loading')}</p>;
  const rows = Object.entries(config).map(([kind, row]) => ({ kind, ...row }));
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('notif.title')}</h1></div>
      <DataTable<{ kind: string } & Row>
        rows={rows}
        rowKey={(r) => r.kind}
        columns={[
          { key: 'kind', header: t('notif.event'), render: (r) => <b>{t(`notif.kind.${r.kind}`)}</b> },
          { key: 'enabled', header: t('notif.enabled'), width: '90px', render: (r) => <Toggle checked={r.enabled} label={t('notif.enabledFor', { name: t(`notif.kind.${r.kind}`) })} onChange={(v) => update(r.kind, { enabled: v, recipients: r.recipients })} /> },
          { key: 'recipients', header: t('notif.recipients'), render: (r) => (
            <Chips multi value={r.recipients} onChange={(v) => update(r.kind, { enabled: r.enabled, recipients: v as Recipient[] })} options={RECIPIENTS.map((x) => ({ value: x, label: t(`notif.to.${x}`) }))} />
          ) },
        ]}
      />
    </>
  );
}
