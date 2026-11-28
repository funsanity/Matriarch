import { useEffect, useState } from 'react';
import { Badge, useT } from '@matriarch/shared/ui';
import { errorText, useSession } from '../app';
import { Field, Toggle } from '../components';

const ROLES = ['generator', 'reviewer', 'curator'] as const;
type Role = (typeof ROLES)[number];
const KINDS = ['anthropic-api', 'openai-api', 'claude-cli', 'codex-cli', 'fake'] as const;
type Kind = (typeof KINDS)[number];
const MASK = '••••';
type Config = { kind: Kind; apiKey?: string; baseUrl?: string; model?: string; binary?: string; fallbacks?: boolean; script?: string } | null;

function RoleCard({ role, initial, label, onSaved }: { role: Role; initial: Config; label: string | null; onSaved(): void }) {
  const s = useSession();
  const t = useT();
  const [kind, setKind] = useState<Kind | ''>(initial?.kind ?? '');
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? '');
  const [model, setModel] = useState(initial?.model ?? '');
  const [binary, setBinary] = useState(initial?.binary ?? '');
  const [fallbacks, setFallbacks] = useState(initial?.fallbacks !== false);
  const [script, setScript] = useState(initial?.script ?? '');
  const [test, setTest] = useState<{ busy: boolean; text?: string; ok?: boolean }>({ busy: false });
  const hasKey = initial?.apiKey === MASK && initial.kind === kind;
  const roleName = t(`model.role.${role}`);

  const build = (): Config => {
    if (!kind) return null;
    const key = apiKey || (hasKey ? MASK : '');
    switch (kind) {
      case 'anthropic-api': return { kind, apiKey: key, ...(baseUrl ? { baseUrl } : {}), ...(model ? { model } : {}), fallbacks };
      case 'openai-api': return { kind, apiKey: key, ...(baseUrl ? { baseUrl } : {}), model };
      case 'claude-cli':
      case 'codex-cli': return { kind, ...(model ? { model } : {}), ...(binary ? { binary } : {}) };
      case 'fake': return { kind, script };
    }
  };
  const save = async () => {
    try {
      await s.api.put('/models', { [role]: build() });
      setApiKey('');
      s.notify(t('common.saved'));
      onSaved();
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  const runTest = async () => {
    setTest({ busy: true });
    try {
      const r = await s.api.post<{ ok: boolean; ms?: number; message?: string }>('/models/test', { role });
      setTest({ busy: false, ok: r.ok, text: r.ok ? t('model.testOk', { ms: r.ms ?? 0 }) : t('model.testFail', { message: r.message ?? '' }) });
    } catch (err) {
      setTest({ busy: false, ok: false, text: t('model.testFail', { message: errorText(err) }) });
    }
  };
  const unclean = (label ?? '').includes('上下文可能不干净') || kind === 'codex-cli';
  return (
    <section className="mx-panel mx-model-card">
      <h3 className="mx-panel-title">
        {roleName}<span className="mx-muted">{t(`model.roleHint.${role}`)}</span>
        <span className="mx-spacer" />
        {label ? <Badge tone="success">{t('model.current')}：{label}</Badge> : <Badge>{t('model.kind.none')}</Badge>}
      </h3>
      {unclean && <p className="mx-hint mx-tone-warning">⚠️ {t('model.unclean')}</p>}
      <div className="mx-form-grid">
        <Field label={t('model.kind')}>
          <select className="mx-select" value={kind} aria-label={`${roleName} ${t('model.kind')}`} onChange={(e) => setKind(e.target.value as Kind | '')}>
            <option value="">{t('model.kind.none')}</option>
            {KINDS.map((k) => <option key={k} value={k}>{t(`model.kind.${k}`)}</option>)}
          </select>
        </Field>
        {(kind === 'anthropic-api' || kind === 'openai-api') && (
          <>
            <Field label={t('model.apiKey')} required={!hasKey}>
              <input className="mx-input" type="password" autoComplete="new-password" value={apiKey} placeholder={hasKey ? t('model.keySet') : ''} aria-label={`${roleName} ${t('model.apiKey')}`} onChange={(e) => setApiKey(e.target.value)} />
            </Field>
            <Field label={t('model.baseUrl')}><input className="mx-input" value={baseUrl} placeholder="https://" onChange={(e) => setBaseUrl(e.target.value)} /></Field>
          </>
        )}
        {kind && kind !== 'fake' && <Field label={t('model.model')} required={kind === 'openai-api'}><input className="mx-input" value={model} placeholder={kind === 'anthropic-api' ? 'claude-opus-5-5' : ''} onChange={(e) => setModel(e.target.value)} /></Field>}
        {(kind === 'claude-cli' || kind === 'codex-cli') && <Field label={t('model.binary')}><input className="mx-input" value={binary} onChange={(e) => setBinary(e.target.value)} /></Field>}
        {kind === 'fake' && <Field label={t('model.script')} required><input className="mx-input" value={script} onChange={(e) => setScript(e.target.value)} /></Field>}
        {kind === 'anthropic-api' && <label className="mx-check"><Toggle checked={fallbacks} onChange={setFallbacks} label={t('model.fallbacks')} />{t('model.fallbacks')}</label>}
      </div>
      <div className="mx-detail-actions">
        <button type="button" className="mx-btn mx-btn-primary" onClick={save}>{t('common.save')}</button>
        <button type="button" className="mx-btn" disabled={test.busy || !label} onClick={runTest}>{test.busy ? t('model.testing') : t('model.test')}</button>
        {test.text && <span className={`mx-test-result ${test.ok ? 'is-ok' : 'is-fail'}`}>{test.ok ? '✓' : '✗'} {test.text}</span>}
      </div>
    </section>
  );
}

/** 模型：生成 / 审查 / 整理三种角色各选配置；密钥只写不读；测试连接。 */
export function Models() {
  const s = useSession();
  const t = useT();
  const [data, setData] = useState<{ models: Record<Role, Config>; labels: Record<Role, string | null> } | null>(null);
  const load = () => s.api.get('/models').then(setData).catch((e) => s.notify(errorText(e), 'danger'));
  useEffect(() => { load(); }, []);
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('model.title')}</h1></div>
      {!data ? <p className="mx-muted">{t('common.loading')}</p> : ROLES.map((r) => <RoleCard key={`${r}-${JSON.stringify(data.models[r])}`} role={r} initial={data.models[r]} label={data.labels?.[r] ?? null} onSaved={load} />)}
    </>
  );
}
