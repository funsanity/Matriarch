import { useState } from 'react';
import { LangSwitch, Logo, useT } from '@matriarch/shared/ui';
import type { Api } from '../api';

export function Login({ api, onDone }: { api: Api; onDone(): void }) {
  const t = useT();
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.post('/auth/login', { name, password });
      onDone();
    } catch {
      setError(t('login.failed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mx-login">
      <form className="mx-login-card" onSubmit={submit}>
        <div className="mx-login-brand"><Logo size={44} /><div><h1>{t('app.name')}</h1><p className="mx-muted">{t('app.tagline')}</p></div></div>
        <h2>{t('login.title')}</h2>
        <div className="mx-field"><label htmlFor="mx-login-name">{t('login.name')}</label><input id="mx-login-name" className="mx-input" autoComplete="username" value={name} onChange={(e) => setName(e.target.value)} autoFocus /></div>
        <div className="mx-field"><label htmlFor="mx-login-pw">{t('login.password')}</label><input id="mx-login-pw" className="mx-input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></div>
        {error && <p className="mx-field-error" role="alert">{error}</p>}
        <button type="submit" className="mx-btn mx-btn-primary mx-btn-block" disabled={busy || !name || !password}>{t('login.submit')}</button>
        <div className="mx-login-foot"><LangSwitch /></div>
      </form>
    </div>
  );
}
