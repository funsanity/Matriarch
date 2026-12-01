import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Chips, useLeaveGuard, useT } from '@matriarch/shared/ui';
import { errorText, useSession } from '../app';
import { Field, Toggle } from '../components';

type SpotAction = 'review-pass' | 'auto-activate' | 'update' | 'expire' | 'merge' | 'delete' | 'promote' | 'relearn';
const SPOT_ACTIONS: SpotAction[] = ['review-pass', 'auto-activate', 'update', 'expire', 'merge', 'delete', 'promote', 'relearn'];
const HEALTH_PARTS = ['review', 'usage', 'evidence', 'freshness'] as const;

interface Settings {
  executionMode: 'confirm' | 'direct';
  recall: { perInjectMax: number; perSessionMax: number; getMemoryPerSession: number; bodyMaxChars: number; maybeMax?: number };
  retrieval?: { promptSemantic: boolean; rerank: boolean; defaultTierCap: 'off' | 'split' | 'agent' };
  ciFallback: Record<string, { enabled: boolean; dailyLimit: number }>;
  captureDailyLimit: number;
  readLogRetentionDays: number;
  recycleRetentionDays?: number;
  pollSeconds: number;
  aiLimits: { perRun: number; perDay: number };
  // 二期（旧服务端可能没有）
  health?: { weights: Record<(typeof HEALTH_PARTS)[number], number>; deleteBelow: number; reviewBelow: number; readHalfLifeDays: number; staleDays: number };
  reviewSchedule?: { enabled: boolean; hour: number; dailyQuota: number; projectIds: string[] };
  spotCheck?: { rates: Record<SpotAction, number>; nearThreshold: number; popular: number; flips: number; pauseRate: number; minDecided: number; windowDays: number };
  brief?: { enabled: boolean; weekday: number; hour: number };
  // 三期
  realtime?: 'poll' | 'websocket';
}

/** 只能经暂停 / 恢复接口修改的字段，不进入设置表单。 */
const READ_ONLY = ['aiPaused', 'aiRolePaused'];
/** 整体替换保存的映射字段（服务端不做深合并）。 */
const WHOLE = new Set(['ciFallback']);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 只保留改动过的字段（嵌套对象逐层比较），PATCH 时只发这些。 */
export function settingsDiff(base: Record<string, unknown>, next: Record<string, unknown>, top = true): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) {
    if (same(base[k], v)) continue;
    if (isObj(v) && isObj(base[k]) && !(top && WHOLE.has(k))) {
      const d = settingsDiff(base[k] as Record<string, unknown>, v, false);
      if (Object.keys(d).length) out[k] = d;
    } else out[k] = v;
  }
  return out;
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return <section className="mx-panel"><h3 className="mx-panel-title">{title}</h3><div className="mx-form-grid">{children}</div></section>;
}

/** 重排状态（off / loading / loaded / missing）的本地化文字；未知值原样显示。 */
const RERANK_STATUSES = ['off', 'loading', 'loaded', 'missing'];
const rerankStatusLabel = (t: (k: string) => string, status: string): string => (RERANK_STATUSES.includes(status) ? t(`set.retrieval.status.${status}`) : status);

function Num({ label, value, onChange, min = 0, max, step, hint }: { label: string; value: number; onChange(v: number): void; min?: number; max?: number; step?: number; hint?: string }) {
  return <Field label={label} hint={hint}><input className="mx-input" type="number" min={min} max={max} step={step} value={value} aria-label={label} onChange={(e) => onChange(Number(e.target.value))} /></Field>;
}

/** 设置：全部字段分组编辑；保存时只提交改动过的字段，即时生效。 */
export function Settings() {
  const s = useSession();
  const t = useT();
  const [base, setBase] = useState<Settings | null>(null);
  const [v, setV] = useState<Settings | null>(null);
  const [rerank, setRerank] = useState<{ status: string; path: string } | null>(null);
  useEffect(() => {
    s.api.get<{ settings: Settings & Record<string, unknown>; rerankStatus?: string; rerankModelPath?: string }>('/settings').then((r) => {
      if (r.rerankStatus !== undefined) setRerank({ status: r.rerankStatus, path: r.rerankModelPath ?? '' });
      const rest: Record<string, unknown> = { ...r.settings };
      for (const k of READ_ONLY) delete rest[k];
      setBase(rest as unknown as Settings);
      setV(rest as unknown as Settings);
    }).catch((e) => s.notify(errorText(e), 'danger'));
  }, []);
  const patch = v && base ? settingsDiff(base as unknown as Record<string, unknown>, v as unknown as Record<string, unknown>) : {};
  const dirty = Object.keys(patch).length > 0;
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (!v || saving) return;
    if (!dirty) return s.notify(t('set.noChanges'));
    setSaving(true);
    try {
      await s.api.patch('/settings', patch);
      setBase(v);
      s.notify(t('common.saved'));
    } catch (err) {
      s.notify(errorText(err), 'danger');
    } finally {
      setSaving(false);
    }
  };
  useLeaveGuard(dirty ? t('set.leaveConfirm') : null);
  // Ctrl / ⌘ + S 保存（用 ref 取最新的 save，监听只注册一次）
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void saveRef.current(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  if (!v || !base) return <p className="mx-muted">{t('common.loading')}</p>;
  const set = <K extends keyof Settings>(k: K, val: Settings[K]) => setV({ ...v, [k]: val });
  const ci = (pid: string) => v.ciFallback[pid] ?? { enabled: true, dailyLimit: 20 };
  const { health, reviewSchedule, spotCheck, brief, retrieval } = v;
  return (
    <>
      <div className="mx-page-head mx-sticky-bar">
        <h1 className="mx-page-title">{t('set.title')}</h1>
        <span className="mx-spacer" />
        {dirty && <span className="mx-unsaved" role="status">{t('set.unsaved')}</span>}
        <button type="button" className="mx-btn mx-btn-primary" disabled={!dirty || saving} title={t('set.saveShortcut')} onClick={save}>{t('set.save')}</button>
      </div>
      <Group title={t('set.executionMode')}>
        {(['confirm', 'direct'] as const).map((m) => (
          <label key={m} className="mx-radio"><input type="radio" name="mode" checked={v.executionMode === m} onChange={() => set('executionMode', m)} />{t(`set.executionMode.${m}`)}</label>
        ))}
      </Group>
      <Group title={t('set.recall')}>
        {(['perInjectMax', 'perSessionMax', 'getMemoryPerSession', 'bodyMaxChars'] as const).map((k) => (
          <Num key={k} label={t(`set.recall.${k}`)} value={v.recall[k]} min={1} onChange={(n) => set('recall', { ...v.recall, [k]: n })} />
        ))}
        {v.recall.maybeMax !== undefined && <Num label={t('set.recall.maybeMax')} hint={t('set.recall.maybeMaxHint')} value={v.recall.maybeMax} min={0} max={5} onChange={(n) => set('recall', { ...v.recall, maybeMax: n })} />}
      </Group>
      {retrieval && (
        <Group title={t('set.retrieval')}>
          <div>
            <label className="mx-check"><Toggle checked={retrieval.promptSemantic} label={t('set.retrieval.promptSemantic')} onChange={(e) => set('retrieval', { ...retrieval, promptSemantic: e })} />{t('set.retrieval.promptSemantic')}</label>
            <p className="mx-hint">{t('set.retrieval.promptSemanticHint')}</p>
          </div>
          <Field label={t('set.retrieval.defaultTierCap')} hint={t('set.retrieval.defaultTierCapHint')}>
            <select className="mx-select" aria-label={t('set.retrieval.defaultTierCap')} value={retrieval.defaultTierCap} onChange={(e) => set('retrieval', { ...retrieval, defaultTierCap: e.target.value as 'off' | 'split' | 'agent' })}>
              {(['off', 'split', 'agent'] as const).map((x) => <option key={x} value={x}>{t(`tier.${x}`)}</option>)}
            </select>
          </Field>
          <div>
            <label className="mx-check"><Toggle checked={retrieval.rerank} label={t('set.retrieval.rerank')} onChange={(e) => set('retrieval', { ...retrieval, rerank: e })} />{t('set.retrieval.rerank')}</label>
            <p className="mx-hint">{t('set.retrieval.rerankHint')}</p>
            {rerank && <p className="mx-hint">{t('set.retrieval.rerankStatus', { status: rerankStatusLabel(t, rerank.status) })}{rerank.path && <><br />{t('set.retrieval.rerankPath', { path: rerank.path })}</>}</p>}
          </div>
        </Group>
      )}
      <Group title={t('set.ci')}>
        <Num label={t('set.captureDailyLimit')} value={v.captureDailyLimit} onChange={(n) => set('captureDailyLimit', n)} />
        {s.projects.filter((p) => !p.builtin).map((p) => (
          <div key={p.id} className="mx-ci-row">
            <b>{p.name}</b>
            <label className="mx-check"><Toggle checked={ci(p.id).enabled} label={`${p.name} ${t('set.ci.enabled')}`} onChange={(e) => set('ciFallback', { ...v.ciFallback, [p.id]: { ...ci(p.id), enabled: e } })} />{t('set.ci.enabled')}</label>
            <input className="mx-input mx-input-num" type="number" min={0} value={ci(p.id).dailyLimit} aria-label={`${p.name} ${t('set.ci.dailyLimit')}`} onChange={(e) => set('ciFallback', { ...v.ciFallback, [p.id]: { ...ci(p.id), dailyLimit: Number(e.target.value) } })} />
            <span className="mx-muted">{t('set.ci.dailyLimit')}</span>
          </div>
        ))}
      </Group>
      <Group title={t('set.retention')}>
        <Num label={t('set.readLogRetentionDays')} value={v.readLogRetentionDays} min={1} onChange={(n) => set('readLogRetentionDays', n)} />
        {v.recycleRetentionDays !== undefined && <Num label={t('set.recycleRetentionDays')} value={v.recycleRetentionDays} min={0} onChange={(n) => set('recycleRetentionDays', n)} />}
      </Group>
      <Group title={t('set.poll')}>
        <Num label={t('set.pollSeconds')} value={v.pollSeconds} min={5} max={3600} onChange={(n) => set('pollSeconds', n)} />
        {v.realtime && (['poll', 'websocket'] as const).map((m) => (
          <label key={m} className="mx-radio"><input type="radio" name="realtime" aria-label={t(`set.realtime.${m}`)} checked={v.realtime === m} onChange={() => set('realtime', m)} />{t(`set.realtime.${m}`)}</label>
        ))}
      </Group>
      <Group title={t('set.aiLimits')}>
        <Num label={t('set.aiLimits.perRun')} value={v.aiLimits.perRun} min={1} onChange={(n) => set('aiLimits', { ...v.aiLimits, perRun: n })} />
        <Num label={t('set.aiLimits.perDay')} value={v.aiLimits.perDay} min={1} onChange={(n) => set('aiLimits', { ...v.aiLimits, perDay: n })} />
      </Group>
      {health && (
        <Group title={t('set.health')}>
          {HEALTH_PARTS.map((k) => (
            <Num key={k} label={t('set.health.weight', { part: t(`review.part.${k}`) })} value={health.weights[k]} max={1} step={0.05} onChange={(n) => set('health', { ...health, weights: { ...health.weights, [k]: n } })} />
          ))}
          <Num label={t('set.health.deleteBelow')} value={health.deleteBelow} max={100} onChange={(n) => set('health', { ...health, deleteBelow: n })} />
          <Num label={t('set.health.reviewBelow')} value={health.reviewBelow} max={100} onChange={(n) => set('health', { ...health, reviewBelow: n })} />
          <Num label={t('set.health.readHalfLifeDays')} value={health.readHalfLifeDays} min={1} onChange={(n) => set('health', { ...health, readHalfLifeDays: n })} />
          <Num label={t('set.health.staleDays')} value={health.staleDays} min={1} onChange={(n) => set('health', { ...health, staleDays: n })} />
        </Group>
      )}
      {reviewSchedule && (
        <Group title={t('set.reviewSchedule')}>
          <label className="mx-check"><Toggle checked={reviewSchedule.enabled} label={t('set.reviewSchedule.enabled')} onChange={(e) => set('reviewSchedule', { ...reviewSchedule, enabled: e })} />{t('set.reviewSchedule.enabled')}</label>
          <Num label={t('set.reviewSchedule.hour')} value={reviewSchedule.hour} max={23} onChange={(n) => set('reviewSchedule', { ...reviewSchedule, hour: n })} />
          <Num label={t('set.reviewSchedule.dailyQuota')} value={reviewSchedule.dailyQuota} onChange={(n) => set('reviewSchedule', { ...reviewSchedule, dailyQuota: n })} />
          <Chips multi label={t('set.reviewSchedule.projects')} value={reviewSchedule.projectIds} onChange={(ids) => set('reviewSchedule', { ...reviewSchedule, projectIds: ids as string[] })}
            options={s.projects.map((p) => ({ value: p.id, label: p.name }))} />
        </Group>
      )}
      {spotCheck && (
        <Group title={t('set.spotCheck')}>
          {SPOT_ACTIONS.map((a) => (
            <Num key={a} label={t('set.spotCheck.rate', { action: t(`spot.action.${a}`) })} value={spotCheck.rates[a]} max={1} step={0.05} onChange={(n) => set('spotCheck', { ...spotCheck, rates: { ...spotCheck.rates, [a]: n } })} />
          ))}
          <Num label={t('set.spotCheck.nearThreshold')} value={spotCheck.nearThreshold} max={100} onChange={(n) => set('spotCheck', { ...spotCheck, nearThreshold: n })} />
          <Num label={t('set.spotCheck.popular')} value={spotCheck.popular} min={1} onChange={(n) => set('spotCheck', { ...spotCheck, popular: n })} />
          <Num label={t('set.spotCheck.flips')} value={spotCheck.flips} min={1} onChange={(n) => set('spotCheck', { ...spotCheck, flips: n })} />
          <Num label={t('set.spotCheck.pauseRate')} value={spotCheck.pauseRate} max={1} step={0.05} onChange={(n) => set('spotCheck', { ...spotCheck, pauseRate: n })} />
          <Num label={t('set.spotCheck.minDecided')} value={spotCheck.minDecided} min={1} onChange={(n) => set('spotCheck', { ...spotCheck, minDecided: n })} />
          <Num label={t('set.spotCheck.windowDays')} value={spotCheck.windowDays} min={1} onChange={(n) => set('spotCheck', { ...spotCheck, windowDays: n })} />
        </Group>
      )}
      {brief && (
        <Group title={t('set.brief')}>
          <label className="mx-check"><Toggle checked={brief.enabled} label={t('set.brief.enabled')} onChange={(e) => set('brief', { ...brief, enabled: e })} />{t('set.brief.enabled')}</label>
          <Field label={t('set.brief.weekday')}>
            <select className="mx-select" aria-label={t('set.brief.weekday')} value={brief.weekday} onChange={(e) => set('brief', { ...brief, weekday: Number(e.target.value) })}>
              {[1, 2, 3, 4, 5, 6, 0].map((d) => <option key={d} value={d}>{t(`weekday.${d}`)}</option>)}
            </select>
          </Field>
          <Num label={t('set.brief.hour')} value={brief.hour} max={23} onChange={(n) => set('brief', { ...brief, hour: n })} />
        </Group>
      )}
    </>
  );
}
