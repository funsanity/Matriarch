import { useEffect, useState } from 'react';
import type { Id, ReviewRun } from '@matriarch/shared/types';
import { Badge, Chips, DataTable, EmptyState, useT } from '@matriarch/shared/ui';
import { qs } from '../api';
import { errorText, useSession } from '../app';
import { decideProposal, fmtTime, ProposalCard, runSummaryText, type ProposalView } from '../proposals';
import { useRoute } from '../router';

const RUN_TONE = { queued: 'neutral', running: 'primary', done: 'success', failed: 'danger' } as const;

/** 复审中心：按项目 / 类型 / 健康分（或选中的几条）圈定范围，显示预计模型调用次数后开始；运行记录与待确认建议。 */
export function ReviewCenter() {
  const s = useSession();
  const t = useT();
  const { query, navigate } = useRoute();
  const ids = (query.get('ids') ?? '').split(',').filter(Boolean);
  const [typeId, setTypeId] = useState('');
  const [healthBelow, setHealthBelow] = useState('');
  const [estimate, setEstimate] = useState<{ count: number; modelCalls: number } | null>(null);
  const [runs, setRuns] = useState<ReviewRun[] | null>(null);
  const [runFilter, setRunFilter] = useState<Id | null>(null);
  const [proposals, setProposals] = useState<ProposalView[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const reload = () => setTick((n) => n + 1);

  // 选中的几条：项目由服务端按记忆补全（可能在公共知识库）
  const scope = ids.length
    ? { ids }
    : { projectId: s.projectId, ...(typeId ? { typeId } : {}), ...(healthBelow ? { healthBelow: Number(healthBelow) } : {}) };
  const scopeKey = JSON.stringify(scope);

  useEffect(() => {
    setEstimate(null);
    s.api.get<{ count: number; modelCalls: number }>(`/reviews/estimate${qs({ project: ids.length ? '' : s.projectId, type: ids.length ? '' : typeId, healthBelow: ids.length ? '' : healthBelow, ids: ids.join(',') })}`)
      .then(setEstimate).catch((e) => s.notify(errorText(e), 'danger'));
  }, [scopeKey]);

  useEffect(() => {
    s.api.get<{ runs: ReviewRun[] }>(`/reviews${qs({ project: s.projectId })}`).then((r) => setRuns(r.runs)).catch(() => setRuns([]));
    s.api.get<{ proposals: ProposalView[] }>(`/proposals${qs({ project: s.projectId, status: 'proposed', run: runFilter })}`).then((r) => setProposals(r.proposals)).catch(() => setProposals([]));
  }, [s.projectId, runFilter, tick]);

  // 有运行未结束时轮询
  const active = (runs ?? []).some((r) => r.status === 'running' || r.status === 'queued');
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(reload, 3000);
    return () => clearInterval(timer);
  }, [active]);

  const start = async () => {
    setBusy(true);
    try {
      await s.api.post('/reviews', { scope });
      s.notify(t('rc.started'));
      reload();
    } catch (err) {
      s.notify(errorText(err), 'danger');
    } finally {
      setBusy(false);
    }
  };
  const decide = async (id: Id, action: 'apply' | 'reject') => {
    await decideProposal(s, t, id, action);
    reload();
  };

  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('rc.title')}</h1></div>
      <section className="mx-panel">
        <h3 className="mx-panel-title">{t('rc.startTitle')}</h3>
        {ids.length ? (
          <p>
            <Badge tone="primary">{t('rc.scope.ids', { n: ids.length })}</Badge>{' '}
            <button type="button" className="mx-btn mx-btn-sm mx-btn-ghost" onClick={() => navigate('/reviews')}>{t('rc.scope.clearIds')}</button>
          </p>
        ) : (
          <div className="mx-filters">
            <Chips label={t('rc.scope.health')} value={healthBelow} onChange={(v) => setHealthBelow(v as string)}
              options={[{ value: '', label: t('rc.health.all') }, { value: '60', label: t('rc.health.below', { n: 60 }) }, { value: '30', label: t('rc.health.below', { n: 30 }) }]} />
            <Chips label={t('rc.scope.type')} value={typeId} onChange={(v) => setTypeId(v as string)}
              options={[{ value: '', label: t('common.all') }, ...s.types.filter((x) => !x.personal).map((x) => ({ value: x.id, label: x.name }))]} />
          </div>
        )}
        <div className="mx-detail-actions">
          <span className="mx-muted" role="status">{estimate ? t('rc.estimate', { count: estimate.count, calls: estimate.modelCalls }) : t('rc.estimateLoading')}</span>
          <span className="mx-spacer" />
          <button type="button" className="mx-btn mx-btn-primary" disabled={busy || !estimate || estimate.count === 0} onClick={start}>{t('rc.start')}</button>
        </div>
      </section>

      <section className="mx-panel">
        <h3 className="mx-panel-title">{t('rc.runs')}</h3>
        {runs === null ? <p className="mx-muted">{t('common.loading')}</p> : (
          <DataTable<ReviewRun>
            rows={runs}
            rowKey={(r) => r.id}
            selectedKey={runFilter ?? undefined}
            onRowClick={(r) => setRunFilter(r.id === runFilter ? null : r.id)}
            empty={<EmptyState title={t('rc.noRuns')} />}
            columns={[
              { key: 'time', header: t('rc.run.time'), width: '9rem', render: (r) => fmtTime(r.startedAt) },
              { key: 'kind', header: t('rc.run.kind'), render: (r) => t(`rc.run.kind.${r.kind}`) },
              { key: 'status', header: t('rc.run.status'), render: (r) => <Badge tone={RUN_TONE[r.status]}>{t(`rc.run.status.${r.status}`)}</Badge> },
              { key: 'summary', header: t('rc.run.summary'), render: (r) => (r.error ? <span className="mx-field-error">{r.error}</span> : runSummaryText(t, r.summary)) },
            ]}
          />
        )}
      </section>

      <section>
        <div className="mx-page-head">
          <h3 className="mx-panel-title">{t('rc.proposals')}</h3>
          {runFilter && <><Badge tone="primary">{t('rc.proposals.ofRun')}</Badge><button type="button" className="mx-btn mx-btn-sm mx-btn-ghost" onClick={() => setRunFilter(null)}>{t('rc.proposals.showAll')}</button></>}
        </div>
        {proposals === null ? <p className="mx-muted">{t('common.loading')}</p> : proposals.length === 0 ? <EmptyState title={t('rc.noProposals')} /> : proposals.map((p) => (
          <ProposalCard key={p.id} p={p} actions={<>
            <button type="button" className="mx-btn mx-btn-primary" onClick={() => decide(p.id, 'apply')}>{t('rc.apply')}</button>
            <button type="button" className="mx-btn" onClick={() => decide(p.id, 'reject')}>{t('rc.reject')}</button>
          </>} />
        ))}
      </section>
    </>
  );
}
