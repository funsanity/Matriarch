import { useEffect, useState } from 'react';
import type { MemoryBody } from '@matriarch/shared/types';
import { Badge, EmptyState, useT } from '@matriarch/shared/ui';
import { isVerificationMissing } from '@matriarch/shared/verification';
import { errorText } from '../api';
import { useLocal } from '../app';

interface PersonalMemory { id: string; file: string; title: string; summary: string; createdAt: string; body: MemoryBody; evidence: { path: string }[] }

/** 个人记忆：只在本机；验证过的可一键共享给团队（走同一条审查流水线）。 */
export function Personal() {
  const s = useLocal();
  const t = useT();
  const [list, setList] = useState<PersonalMemory[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState('');
  const load = () => s.client.local.get<{ memories: PersonalMemory[] }>('/personal').then((r) => setList(r.memories)).catch((e) => { s.notify(errorText(e), 'danger'); setList([]); });
  useEffect(() => { load(); }, []);

  const share = async (m: PersonalMemory) => {
    setBusy(m.file);
    try {
      const r = await s.client.local.post<{ kind: string; score?: number; comments?: string; reason?: string }>('/personal/share', { file: m.file });
      if (r.kind === 'returned') s.notify(t('cap.result.returned', { score: r.score ?? 0, comments: r.comments ?? '' }), 'danger');
      else if (r.kind === 'not-worth') s.notify(t('cap.notWorth', { reason: r.reason ?? '' }), 'danger');
      else s.notify(t(`cap.result.${r.kind}`));
    } catch (err) {
      const code = (err as { code?: string }).code;
      s.notify(code === 'EVIDENCE_MISSING' ? t('personal.evidenceMissing', { message: (err as Error).message }) : errorText(err), 'danger');
    } finally {
      setBusy('');
    }
  };

  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('personal.title')}</h1></div>
      <p className="mx-muted">{t('personal.hint')}</p>
      {list === null ? <p className="mx-muted">{t('common.loading')}</p> : list.length === 0 ? <EmptyState title={t('personal.empty')} /> : (
        <div className="mx-list-col">
          {list.map((m) => {
            const missing = isVerificationMissing(m.body?.verification ?? '');
            return (
              <article key={m.file} className="mx-panel mx-personal">
                <div className="mx-card-head">
                  <button type="button" className="mx-link mx-card-title" aria-expanded={open === m.file} onClick={() => setOpen(open === m.file ? null : m.file)}>{m.title}</button>
                  <span className="mx-spacer" />
                  {missing && <Badge tone="warning">{t('cap.verifyMissing')}</Badge>}
                  <button type="button" className="mx-btn mx-btn-sm mx-btn-primary" disabled={missing || s.offline || busy === m.file} onClick={() => share(m)}>{t('personal.share')}</button>
                </div>
                <p className="mx-card-summary">{m.summary}</p>
                {open === m.file && (
                  <dl className="mx-body-list">
                    {(Object.keys(m.body ?? {}) as (keyof MemoryBody)[]).filter((k) => m.body[k]?.trim()).map((k) => (
                      <div key={k}><dt>{t(`body.${k}`)}</dt><dd>{m.body[k]}</dd></div>
                    ))}
                  </dl>
                )}
              </article>
            );
          })}
        </div>
      )}
    </>
  );
}
