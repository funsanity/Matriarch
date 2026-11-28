import type { ReactNode } from 'react';
import type { Id, MemoryContent, ProposalKind, ProposalStatus, ReviewRunSummary } from '@matriarch/shared/types';
import { Badge, useT, type Tone } from '@matriarch/shared/ui';
import { errorText, type Session } from './app';
import { Link } from './router';

/** GET /proposals 返回的一条建议（带记忆标题）。 */
export interface ProposalView {
  id: Id;
  runId: Id | null;
  projectId: Id;
  kind: ProposalKind;
  memoryIds: Id[];
  content: Partial<MemoryContent> | null;
  reason: string;
  mustConfirm: boolean;
  mustReason: string | null;
  status: ProposalStatus;
  createdAt: string;
  decidedAt: string | null;
  memories: { id: Id; title: string; status: string | null; version: number | null }[];
}

const KIND_TONE: Record<ProposalKind, Tone> = { merge: 'primary', delete: 'danger', update: 'primary', expire: 'warning', promote: 'success', relearn: 'primary' };
const STATUS_TONE: Record<ProposalStatus, Tone> = { proposed: 'warning', applied: 'success', rejected: 'neutral', undone: 'neutral', stale: 'neutral' };
export type TFn = ReturnType<typeof useT>;
export const fmtTime = (iso: string) => iso.replace('T', ' ').slice(0, 16);

/** 一条整理建议：种类、涉及的记忆、理由、必须确认的原因（醒目）、建议的新内容。 */
export function ProposalCard({ p, actions }: { p: ProposalView; actions?: ReactNode }) {
  const t = useT();
  const [target, ...sources] = p.memories;
  return (
    <article className="mx-panel mx-proposal" aria-label={t(`proposal.kind.${p.kind}`)}>
      <div className="mx-meta">
        <Badge tone={KIND_TONE[p.kind]}>{t(`proposal.kind.${p.kind}`)}</Badge>
        {p.status !== 'proposed' && <Badge tone={STATUS_TONE[p.status]}>{t(`proposal.status.${p.status}`)}</Badge>}
        {p.mustReason && <Badge tone="danger">{t('rc.mustConfirm', { reason: p.mustReason })}</Badge>}
        <span className="mx-meta-spacer" />
        <span className="mx-muted">{fmtTime(p.decidedAt ?? p.createdAt)}</span>
      </div>
      <ul className="mx-proposal-mems">
        {p.kind === 'merge' && target ? (
          <>
            {sources.map((m) => <li key={m.id}><Link to={`/memories?id=${m.id}`}>{m.title}</Link></li>)}
            <li><span className="mx-muted">{t('rc.mergeInto')} →</span> <Link to={`/memories?id=${target.id}`}><b>{target.title}</b></Link></li>
          </>
        ) : p.memories.map((m) => <li key={m.id}><Link to={`/memories?id=${m.id}`}>{m.title}</Link></li>)}
      </ul>
      <p className="mx-reason">{p.reason}</p>
      {p.content && (p.content.title || p.content.summary) && (
        <div className="mx-proposal-content">
          <span className="mx-muted">{t('rc.newContent')}</span>
          {p.content.title && <b>{p.content.title}</b>}
          {p.content.summary && <p>{p.content.summary}</p>}
        </div>
      )}
      {actions && <div className="mx-detail-actions">{actions}</div>}
    </article>
  );
}

/** 确认 / 拒绝一条建议；过时（409）时给出明确提示。返回是否成功。 */
export async function decideProposal(s: Session, t: TFn, id: Id, action: 'apply' | 'reject'): Promise<boolean> {
  try {
    await s.api.post(`/proposals/${id}/${action}`, action === 'reject' ? {} : undefined);
    s.notify(t(action === 'apply' ? 'rc.applied' : 'rc.rejected'));
    return true;
  } catch (err) {
    s.notify((err as { status?: number }).status === 409 ? t('rc.stale') : errorText(err), 'danger');
    return false;
  }
}

/** 一次运行的汇总：审查多少条、各类建议多少、净减少多少条。 */
export function runSummaryText(t: TFn, s: ReviewRunSummary): string {
  const kinds = (Object.keys(s.suggestions) as ProposalKind[]).filter((k) => (s.suggestions[k] ?? 0) > 0).map((k) => `${t(`proposal.kind.${k}`)} ${s.suggestions[k]}`);
  const pending = s.potentialReduction - s.netReduction;
  return [
    t('rc.summary.reviewed', { n: s.reviewed }),
    t('rc.summary.suggestions', { list: kinds.length ? kinds.join('、') : t('common.none') }),
    t('rc.summary.applied', { n: s.applied }),
    t('rc.summary.net', { n: s.netReduction }) + (pending > 0 ? `（${t('rc.summary.potential', { n: pending })}）` : ''),
    ...(s.dropped ? [t('rc.summary.dropped', { n: s.dropped })] : []),
    t('rc.summary.calls', { n: s.modelCalls }),
  ].join('；');
}
