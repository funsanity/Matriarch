import { useEffect, useState } from 'react';
import type { Memory } from '@matriarch/shared/types';
import { Badge, ConfirmButton, EmptyState, useT, type MemoryExtras } from '@matriarch/shared/ui';
import { errorText, useSession } from './app';
import { FieldDiff, type ContentSnap } from './diff';
import { fmtTime } from './proposals';

type VersionRow = NonNullable<MemoryExtras['versions']>[number];

/** 版本历史：任选两个版本对比字段差异；把内容回滚到某个历史版本（生成新版本，可撤销）。 */
export function VersionsPanel({ memory: m, versions, onRolledBack }: { memory: Memory; versions: VersionRow[] | undefined; onRolledBack(): void }) {
  const s = useSession();
  const t = useT();
  const sorted = [...(versions ?? [])].sort((a, b) => b.version - a.version);
  const [a, setA] = useState<number | null>(null);
  const [b, setB] = useState<number | null>(null);
  const [snaps, setSnaps] = useState<Record<number, ContentSnap>>({});
  const va = a ?? sorted[1]?.version ?? sorted[0]?.version ?? null;
  const vb = b ?? sorted[0]?.version ?? null;

  useEffect(() => {
    for (const v of [va, vb]) {
      if (v === null || snaps[v]) continue;
      s.api.get<{ snapshot: ContentSnap }>(`/memories/${m.id}/versions/${v}`)
        .then((r) => setSnaps((x) => ({ ...x, [v]: r.snapshot })))
        .catch((e) => s.notify(errorText(e), 'danger'));
    }
  }, [va, vb]);

  if (!versions) return <p className="mx-muted">{t('common.loading')}</p>;
  if (sorted.length === 0) return <EmptyState title={t('detail.noVersions')} />;
  const canEdit = m.status !== 'recycled' && s.can('memory.edit', m.projectId);
  const rollback = async (version: number) => {
    try {
      await s.api.post(`/memories/${m.id}/rollback`, { version });
      s.notify(t('ver.rolledBack', { n: version }));
      onRolledBack();
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  const pick = (label: string, value: number | null, set: (v: number) => void) => (
    <select className="mx-select mx-select-sm" aria-label={label} value={value ?? ''} onChange={(e) => set(Number(e.target.value))}>
      {sorted.map((v) => <option key={v.version} value={v.version}>{t('detail.version', { n: v.version })}</option>)}
    </select>
  );
  return (
    <>
      {sorted.length > 1 && (
        <section className="mx-section">
          <div className="mx-meta">
            {pick(t('ver.compareA'), va, setA)}
            <span aria-hidden="true">→</span>
            {pick(t('ver.compareB'), vb, setB)}
          </div>
          {va !== null && vb !== null && snaps[va] && snaps[vb]
            ? <FieldDiff before={snaps[va]!} after={snaps[vb]!} beforeLabel={t('detail.version', { n: va })} afterLabel={t('detail.version', { n: vb })} />
            : <p className="mx-muted">{t('ver.loading')}</p>}
        </section>
      )}
      <ol className="mx-list">
        {sorted.map((v) => (
          <li key={v.version}>
            <b>{t('detail.version', { n: v.version })}</b>
            {v.version === m.version && <Badge tone="success">{t('ver.current')}</Badge>}
            <span className="mx-muted">{v.actor.name ?? v.actor.role ?? v.actor.kind} · {fmtTime(v.createdAt)}</span>
            <span className="mx-spacer" />
            {canEdit && v.version !== m.version && <ConfirmButton tone="primary" onConfirm={() => rollback(v.version)}>{t('ver.rollback')}</ConfirmButton>}
          </li>
        ))}
      </ol>
    </>
  );
}
