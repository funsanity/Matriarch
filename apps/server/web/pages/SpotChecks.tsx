import { useCallback, useEffect, useRef, useState } from 'react';
import type { AiRole, Evidence, Id, MemoryStatus } from '@matriarch/shared/types';
import { Badge, EmptyState, STATUS_TONE, useT } from '@matriarch/shared/ui';
import { errorText, useSession } from '../app';
import { FieldDiff, type ContentSnap } from '../diff';
import { fmtTime } from '../proposals';
import { Link } from '../router';

interface CardMemory { id: Id; projectId: Id; title: string; summary: string; status: MemoryStatus; evidence: Evidence[]; review: { score: number; comments: string; model: string }; verification: string }
export interface SpotCard {
  id: Id; auditId: Id; role: AiRole; action: string; memoryIds: Id[]; reason: string; must: string | null;
  before: unknown; after: unknown; status: 'pending' | 'confirmed' | 'overturned'; createdAt: string;
  memories: CardMemory[]; diff: { before: ContentSnap | null; after: ContentSnap | null } | null;
}

const KNOWN_ACTIONS = new Set(['review-pass', 'auto-activate', 'update', 'expire', 'merge', 'delete', 'promote', 'relearn']);
/** 动作名 → 文案；未知动作原样显示。 */
const actionLabel = (t: ReturnType<typeof useT>, action: string) => (KNOWN_ACTIONS.has(action) ? t(`spot.action.${action}`) : action);

/** 无内容差异时（状态变化、审查通过）的前后摘要。 */
function StateChange({ before, after }: { before: unknown; after: unknown }) {
  const t = useT();
  const b = (before ?? {}) as { status?: MemoryStatus };
  const a = (after ?? {}) as { status?: MemoryStatus; score?: number; threshold?: number };
  if (!b.status && !a.status && a.score === undefined) return <p className="mx-muted">{t('spot.noDiff')}</p>;
  return (
    <div className="mx-feedback">
      {(b.status || a.status) && (
        <span className="mx-fb mx-tone-neutral">
          {t('spot.status')}{' '}
          {b.status ? <Badge tone={STATUS_TONE[b.status]}>{t(`status.${b.status}`)}</Badge> : '—'} → {a.status ? <Badge tone={STATUS_TONE[a.status]}>{t(`status.${a.status}`)}</Badge> : '—'}
        </span>
      )}
      {a.score !== undefined && <span className="mx-fb mx-tone-primary">{t('spot.score', { score: a.score, threshold: a.threshold ?? '—' })}</span>}
    </div>
  );
}

/** 一张抽查卡片：AI 的决定、理由、前后对比、相关证据，一屏看完。 */
function Card({ c }: { c: SpotCard }) {
  const t = useT();
  return (
    <article className="mx-panel mx-spot" aria-label={t('spot.title')}>
      <div className="mx-meta">
        <h2 className="mx-spot-decision">{t('spot.decision', { role: t(`ai.role.${c.role}`), action: actionLabel(t, c.action) })}</h2>
        {c.must && <Badge tone="danger">{t('spot.must', { reason: c.must })}</Badge>}
        <span className="mx-meta-spacer" />
        <span className="mx-muted">{fmtTime(c.createdAt)}</span>
      </div>
      <section className="mx-section is-accent">
        <h5>{t('spot.reason')}</h5>
        <p className="mx-pre">{c.reason || t('spot.noReason')}</p>
      </section>
      <section className="mx-section">
        <h5>{t('spot.diff')}</h5>
        {c.diff ? <FieldDiff before={c.diff.before} after={c.diff.after} /> : <StateChange before={c.before} after={c.after} />}
      </section>
      <section className="mx-section">
        <h5>{t('spot.evidence')}</h5>
        {c.memories.length === 0 ? <p className="mx-muted">{t('common.none')}</p> : (
          <ul className="mx-spot-mems">
            {c.memories.map((m) => (
              <li key={m.id}>
                <div className="mx-meta">
                  <Link to={`/memories?id=${m.id}`}><b>{m.title}</b></Link>
                  <Badge tone={STATUS_TONE[m.status]}>{t(`status.${m.status}`)}</Badge>
                  <span className="mx-muted">{t('detail.reviewScore')} {m.review.score}</span>
                </div>
                <dl className="mx-kv">
                  <dt>{t('body.verification')}</dt><dd>{m.verification}</dd>
                  <dt>{t('detail.evidence')}</dt>
                  <dd>{m.evidence.length ? m.evidence.map((e) => <code key={e.path + (e.lines ?? '')}>{e.path}{e.lines ? `:${e.lines}` : ''}</code>) : '—'}</dd>
                </dl>
              </li>
            ))}
          </ul>
        )}
      </section>
    </article>
  );
}

/** 抽查卡片：逐张处理；Y 确认、N 推翻（推翻即撤销该操作），处理后自动下一张。只有人类能处理。 */
export function SpotChecks() {
  const s = useSession();
  const t = useT();
  const [cards, setCards] = useState<SpotCard[] | null>(null);
  const [index, setIndex] = useState(0);
  const [note, setNote] = useState('');
  const busy = useRef(false);

  useEffect(() => {
    if (s.me.kind !== 'human') return;
    s.api.get<{ spotChecks: SpotCard[] }>('/spot-checks?status=pending').then((r) => setCards(r.spotChecks)).catch((e) => { s.notify(errorText(e), 'danger'); setCards([]); });
  }, [s.projectId]);

  const current = cards?.[Math.min(index, cards.length - 1)] ?? null;
  const decide = useCallback(async (action: 'confirm' | 'overturn') => {
    if (!current || busy.current) return;
    busy.current = true;
    try {
      await s.api.post(`/spot-checks/${current.id}/${action}`, action === 'overturn' && note.trim() ? { note: note.trim() } : {});
      s.notify(t(action === 'confirm' ? 'spot.confirmed' : 'spot.overturned'));
      setCards((xs) => (xs ?? []).filter((x) => x.id !== current.id));
      setNote('');
    } catch (err) {
      s.notify(errorText(err), 'danger');
    } finally {
      busy.current = false;
    }
  }, [current, note]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      const k = e.key.toLowerCase();
      if (k === 'y') decide('confirm');
      else if (k === 'n') decide('overturn');
      else if (e.key === 'ArrowRight' && cards) setIndex((i) => Math.min(i + 1, cards.length - 1));
      else if (e.key === 'ArrowLeft') setIndex((i) => Math.max(i - 1, 0));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [decide, cards]);

  if (s.me.kind !== 'human') return <EmptyState title={t('spot.humanOnly')} />;
  if (cards === null) return <p className="mx-muted">{t('common.loading')}</p>;
  const pos = Math.min(index, cards.length - 1);
  return (
    <>
      <div className="mx-page-head">
        <h1 className="mx-page-title">{t('spot.title')}</h1>
        {cards.length > 0 && <span className="mx-badge">{t('spot.position', { i: pos + 1, n: cards.length })}</span>}
        <span className="mx-spacer" />
        <span className="mx-muted">{t('spot.keys')}</span>
      </div>
      {!current ? <EmptyState title={t('spot.done')} /> : (
        <>
          <Card key={current.id} c={current} />
          <div className="mx-panel mx-spot-actions">
            <button type="button" className="mx-btn mx-btn-ghost" disabled={pos === 0} onClick={() => setIndex(pos - 1)}>← {t('spot.prev')}</button>
            <button type="button" className="mx-btn mx-btn-ghost" disabled={pos >= cards.length - 1} onClick={() => setIndex(pos + 1)}>{t('spot.next')} →</button>
            <span className="mx-spacer" />
            <input className="mx-input" placeholder={t('spot.note')} aria-label={t('spot.note')} value={note} onChange={(e) => setNote(e.target.value)} />
            <button type="button" className="mx-btn mx-btn-danger" onClick={() => decide('overturn')}>{t('spot.overturn')}</button>
            <button type="button" className="mx-btn mx-btn-primary" onClick={() => decide('confirm')}>{t('spot.confirm')}</button>
          </div>
        </>
      )}
    </>
  );
}
