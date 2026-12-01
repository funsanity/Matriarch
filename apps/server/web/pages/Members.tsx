import { useEffect, useState } from 'react';
import type { Member } from '@matriarch/shared/types';
import { Badge, DataTable, useT } from '@matriarch/shared/ui';
import { errorText, useSession } from '../app';
import { Field } from '../components';
import { CopyField } from '../copy';
import { InstallCard, MemberInstallPanel, type InstallInfo } from './MemberInstall';

type Row = Member & { ownerName: string | null };

function TokenOnce({ name, token, onClose }: { name: string; token: string; onClose(): void }) {
  const t = useT();
  return (
    <div className="mx-panel mx-token-once" role="alert">
      <div className="mx-panel-title">🔑 {name}<span className="mx-spacer" /><button type="button" className="mx-btn mx-btn-ghost mx-btn-sm" onClick={onClose}>{t('common.close')}</button></div>
      <p className="mx-muted">{t('mb.tokenOnce')}</p>
      <CopyField text={token} />
    </div>
  );
}

function NewMember({ humans, onCreated }: { humans: Row[]; onCreated(): void }) {
  const s = useSession();
  const t = useT();
  const [kind, setKind] = useState<'human' | 'agent'>('human');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [isAdmin, setIsAdmin] = useState(false);
  const [emails, setEmails] = useState('');
  const submit = async () => {
    try {
      const gitEmails = emails.split(/[,\s]+/).filter(Boolean);
      await s.api.post('/members', kind === 'human' ? { name, kind, password, isAdmin, gitEmails } : { name, kind, ownerId, isAdmin });
      setName(''); setPassword(''); setEmails('');
      s.notify(t('common.saved'));
      onCreated();
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  return (
    <section className="mx-panel">
      <h3 className="mx-panel-title">{t('mb.new')}</h3>
      <div className="mx-form-grid">
        <Field label={t('mb.kind')}>
          <select className="mx-select" value={kind} onChange={(e) => setKind(e.target.value as 'human' | 'agent')}>
            <option value="human">{t('mb.human')}</option><option value="agent">{t('mb.agent')}</option>
          </select>
        </Field>
        <Field label={t('common.name')} required><input className="mx-input" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        {kind === 'human' ? (
          <>
            <Field label={t('mb.password')} required><input className="mx-input" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
            <Field label={t('mb.gitEmails')} hint={t('mb.gitEmailsHint')}><input className="mx-input" value={emails} onChange={(e) => setEmails(e.target.value)} /></Field>
          </>
        ) : (
          <Field label={t('mb.owner')} required>
            <select className="mx-select" value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
              <option value="">{t('type.choose')}</option>
              {humans.map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
            </select>
          </Field>
        )}
        <label className="mx-check"><input type="checkbox" checked={isAdmin} onChange={(e) => setIsAdmin(e.target.checked)} />{t('mb.admin')}</label>
      </div>
      {kind === 'human' && <p className="mx-hint">ℹ️ {t('mb.autoAgent')}</p>}
      <button type="button" className="mx-btn mx-btn-primary" disabled={!name || (kind === 'human' ? password.length < 4 : !ownerId)} onClick={submit}>{t('common.add')}</button>
    </section>
  );
}

/** 成员：区分人和 Agent（显示负责人），生成令牌（只显示一次），登记 Git 邮箱。 */
export function Members() {
  const s = useSession();
  const t = useT();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [token, setToken] = useState<{ name: string; token: string } | null>(null);
  const [editing, setEditing] = useState<{ id: string; emails: string } | null>(null);
  const [install, setInstall] = useState<{ info: InstallInfo | null; error: string | null }>({ info: null, error: null });
  const [installFor, setInstallFor] = useState<string | null>(null);
  const load = () => s.api.get<{ members: Row[] }>('/members').then((r) => setRows(r.members)).catch((e) => { s.notify(errorText(e), 'danger'); setRows([]); });
  useEffect(() => {
    load();
    s.api.get<InstallInfo>('/install-info').then((info) => setInstall({ info, error: null })).catch((e) => setInstall({ info: null, error: errorText(e) }));
  }, []);
  const patch = async (id: string, body: Record<string, unknown>) => {
    try {
      await s.api.patch(`/members/${id}`, body);
      s.notify(t('common.saved'));
      load();
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  const issue = async (m: Row) => {
    try {
      const r = await s.api.post<{ token: string }>(`/members/${m.id}/tokens`, { label: 'admin-web' });
      setToken({ name: m.name, token: r.token });
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  const humans = (rows ?? []).filter((m) => m.kind === 'human' && !m.disabled);
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('mb.title')}</h1></div>
      {token && <TokenOnce name={token.name} token={token.token} onClose={() => setToken(null)} />}
      <InstallCard info={install.info} error={install.error} />
      {installFor !== null && install.info && <MemberInstallPanel name={installFor} serverUrl={install.info.serverUrl} onClose={() => setInstallFor(null)} />}
      {rows === null ? <p className="mx-muted">{t('common.loading')}</p> : (
        <DataTable<Row>
          rows={rows}
          rowKey={(m) => m.id}
          columns={[
            { key: 'name', header: t('common.name'), render: (m) => <div className="mx-member"><span className={`mx-avatar${m.kind === 'agent' ? ' is-agent' : ''}`}>{m.kind === 'agent' ? '🤖' : m.name.slice(0, 1).toUpperCase()}</span><div><b>{m.name}</b>{m.kind === 'human' && m.usingDefaultPassword && <> <Badge tone="warning" title={t('mb.defaultPasswordHint')}>{t('mb.defaultPassword')}</Badge></>}{m.kind === 'agent' && <div className="mx-muted">{t('mb.ownerOf', { name: m.ownerName ?? '—' })}{m.isDefaultAgent && ` · ${t('mb.defaultAgent')}`}</div>}</div></div> },
            { key: 'kind', header: t('mb.kind'), render: (m) => <Badge tone={m.kind === 'agent' ? 'primary' : 'neutral'}>{m.kind === 'agent' ? t('mb.agent') : t('mb.human')}</Badge> },
            { key: 'admin', header: t('mb.admin'), render: (m) => (m.isAdmin ? <Badge tone="warning">{t('mb.admin')}</Badge> : null) },
            { key: 'emails', header: t('mb.gitEmails'), render: (m) => m.kind === 'agent' ? <span className="mx-muted">—</span> : editing?.id === m.id ? (
              <span className="mx-inline-form"><input className="mx-input" value={editing.emails} onChange={(e) => setEditing({ id: m.id, emails: e.target.value })} aria-label={t('mb.gitEmails')} />
                <button type="button" className="mx-btn mx-btn-sm mx-btn-primary" onClick={() => { patch(m.id, { gitEmails: editing.emails.split(/[,\s]+/).filter(Boolean) }); setEditing(null); }}>{t('common.save')}</button></span>
            ) : <span className="mx-emails">{m.gitEmails.map((e) => <code key={e}>{e}</code>)}<button type="button" className="mx-btn mx-btn-ghost mx-btn-sm" onClick={() => setEditing({ id: m.id, emails: m.gitEmails.join(', ') })}>{t('common.edit')}</button></span> },
            { key: 'tierCap', header: t('tier.capLabel'), render: (m) => m.disabled ? <span className="mx-muted">—</span> : (
              <select className="mx-select mx-select-sm" aria-label={`${m.name} ${t('tier.capLabel')}`} value={m.searchTierCap ?? ''} onChange={(e) => patch(m.id, { searchTierCap: e.target.value === '' ? null : e.target.value })}>
                <option value="">{m.kind === 'agent' && m.ownerId ? t('tier.follow') : t('tier.default')}</option>
                {(['off', 'split', 'agent'] as const).map((x) => <option key={x} value={x}>{t(`tier.${x}`)}</option>)}
              </select>
            ) },
            { key: 'status', header: t('mb.status'), render: (m) => <Badge tone={m.disabled ? 'danger' : 'success'}>{m.disabled ? t('mb.disabled') : t('mb.enabled')}</Badge> },
            { key: 'actions', header: '', align: 'right', render: (m) => (
              <div className="mx-row-actions">
                {m.kind === 'human' && !m.disabled && install.info && <button type="button" className="mx-btn mx-btn-sm" onClick={() => setInstallFor(m.name)}>{t('mb.install.copyFor')}</button>}
                {m.kind === 'agent' && !m.disabled && <button type="button" className="mx-btn mx-btn-sm" onClick={() => issue(m)}>{t('mb.token')}</button>}
                {m.id !== s.me.id && <button type="button" className="mx-btn mx-btn-sm mx-btn-ghost" onClick={() => patch(m.id, { disabled: !m.disabled })}>{m.disabled ? t('mb.enable') : t('mb.disable')}</button>}
              </div>
            ) },
          ]}
        />
      )}
      <NewMember humans={humans} onCreated={load} />
    </>
  );
}
