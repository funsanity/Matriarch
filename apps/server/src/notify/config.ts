import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import type { NotificationKind, Recipient } from '@matriarch/shared/types';
import { DEFAULT_NOTIFICATION_CONFIG } from '../db/seed';

export type ConfigurableKind = keyof typeof DEFAULT_NOTIFICATION_CONFIG;
export interface KindConfig {
  enabled: boolean;
  recipients: Recipient[];
}
export const CONFIGURABLE_KINDS = Object.keys(DEFAULT_NOTIFICATION_CONFIG) as ConfigurableKind[];

const Row = z.object({ enabled: z.boolean(), recipients: z.array(z.enum(['author', 'favoriters', 'maintainers', 'admins'])).max(4) });
export const ConfigPatch = z.object(Object.fromEntries(CONFIGURABLE_KINDS.map((k) => [k, Row])) as Record<ConfigurableKind, typeof Row>).partial().strict();

export function getNotificationConfig(db: Database): Record<ConfigurableKind, KindConfig> {
  const out = Object.fromEntries(CONFIGURABLE_KINDS.map((k) => [k, { enabled: true, recipients: [...DEFAULT_NOTIFICATION_CONFIG[k]] }])) as Record<ConfigurableKind, KindConfig>;
  for (const r of db.query('select kind, enabled, recipients from notification_config').all() as { kind: string; enabled: number; recipients: string }[]) {
    if (r.kind in out) out[r.kind as ConfigurableKind] = { enabled: r.enabled === 1, recipients: JSON.parse(r.recipients) };
  }
  return out;
}

export function patchNotificationConfig(db: Database, patch: z.infer<typeof ConfigPatch>): Record<ConfigurableKind, KindConfig> {
  db.transaction(() => {
    for (const [kind, row] of Object.entries(ConfigPatch.parse(patch))) {
      db.run(
        'insert into notification_config(kind, enabled, recipients) values (?, ?, ?) on conflict(kind) do update set enabled = excluded.enabled, recipients = excluded.recipients',
        [kind, row!.enabled ? 1 : 0, JSON.stringify([...new Set(row!.recipients)])],
      );
    }
  })();
  return getNotificationConfig(db);
}

export function isConfigurable(kind: NotificationKind): kind is ConfigurableKind {
  return (CONFIGURABLE_KINDS as string[]).includes(kind);
}
