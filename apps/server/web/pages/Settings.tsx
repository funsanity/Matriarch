import { useEffect, useState, type ReactNode } from 'react';
import { useT } from '@matriarch/shared/ui';
import { errorText, useSession } from '../app';
import { Field, Toggle } from '../components';

interface Settings {
  executionMode: 'confirm' | 'direct';
  recall: { perInjectMax: number; perSessionMax: number; getMemoryPerSession: number; bodyMaxChars: number };
  ciFallback: Record<string, { enabled: boolean; dailyLimit: number }>;
  captureDailyLimit: number;
  readLogRetentionDays: number;
  pollSeconds: number;
  aiLimits: { perRun: number; perDay: number };
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return <section className="mx-panel"><h3 className="mx-panel-title">{title}</h3><div className="mx-form-grid">{children}</div></section>;
}

function Num({ label, value, onChange, min = 0 }: { label: string; value: number; onChange(v: number): void; min?: number }) {
  return <Field label={label}><input className="mx-input" type="number" min={min} value={value} aria-label={label} onChange={(e) => onChange(Number(e.target.value))} /></Field>;
}

/** 设置：全部字段分组编辑，保存即时生效。 */
export function Settings() {
  const s = useSession();
  const t = useT();
  const [v, setV] = useState<Settings | null>(null);
  useEffect(() => {
    s.api.get<{ settings: Settings & { aiPaused: boolean } }>('/settings').then((r) => { const { aiPaused: _, ...rest } = r.settings as any; setV(rest); }).catch((e) => s.notify(errorText(e), 'danger'));
  }, []);
  if (!v) return <p className="mx-muted">{t('common.loading')}</p>;
  const set = <K extends keyof Settings>(k: K, val: Settings[K]) => setV({ ...v, [k]: val });
  const save = async () => {
    try {
      await s.api.patch('/settings', v);
      s.notify(t('common.saved'));
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  const ci = (pid: string) => v.ciFallback[pid] ?? { enabled: true, dailyLimit: 20 };
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('set.title')}</h1><span className="mx-spacer" /><button type="button" className="mx-btn mx-btn-primary" onClick={save}>{t('set.save')}</button></div>
      <Group title={t('set.executionMode')}>
        {(['confirm', 'direct'] as const).map((m) => (
          <label key={m} className="mx-radio"><input type="radio" name="mode" checked={v.executionMode === m} onChange={() => set('executionMode', m)} />{t(`set.executionMode.${m}`)}</label>
        ))}
      </Group>
      <Group title={t('set.recall')}>
        {(['perInjectMax', 'perSessionMax', 'getMemoryPerSession', 'bodyMaxChars'] as const).map((k) => (
          <Num key={k} label={t(`set.recall.${k}`)} value={v.recall[k]} min={1} onChange={(n) => set('recall', { ...v.recall, [k]: n })} />
        ))}
      </Group>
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
      </Group>
      <Group title={t('set.poll')}>
        <Num label={t('set.pollSeconds')} value={v.pollSeconds} min={1} onChange={(n) => set('pollSeconds', n)} />
      </Group>
      <Group title={t('set.aiLimits')}>
        <Num label={t('set.aiLimits.perRun')} value={v.aiLimits.perRun} min={1} onChange={(n) => set('aiLimits', { ...v.aiLimits, perRun: n })} />
        <Num label={t('set.aiLimits.perDay')} value={v.aiLimits.perDay} min={1} onChange={(n) => set('aiLimits', { ...v.aiLimits, perDay: n })} />
      </Group>
    </>
  );
}
