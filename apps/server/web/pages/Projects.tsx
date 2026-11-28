import { useEffect, useState } from 'react';
import type { MirrorConfig, MirrorMode, MirrorStatus, RoleName } from '@matriarch/shared/types';
import { Badge, ConfirmButton, DataTable, useT } from '@matriarch/shared/ui';
import { errorText, useSession } from '../app';
import { Field } from '../components';

interface Project { id: string; code: string; name: string; repoUrl: string | null; mainBranch: string; builtin: boolean; deletedAt: string | null }
interface RoleRow { memberId: string; role: Exclude<RoleName, 'admin'>; name: string; kind: string }

function Roles({ project }: { project: Project }) {
  const s = useSession();
  const t = useT();
  const [roles, setRoles] = useState<RoleRow[] | null>(null);
  const [members, setMembers] = useState<{ id: string; name: string; kind: string }[]>([]);
  const [adding, setAdding] = useState('');
  useEffect(() => {
    s.api.get(`/projects/${project.id}/roles`).then((r) => setRoles(r.roles)).catch(() => setRoles([]));
    s.api.get('/members').then((r) => setMembers(r.members)).catch(() => {});
  }, [project.id]);
  const save = async () => {
    try {
      await s.api.put(`/projects/${project.id}/roles`, { roles: (roles ?? []).map((r) => ({ memberId: r.memberId, role: r.role })) });
      s.notify(t('common.saved'));
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  if (!roles) return <p className="mx-muted">{t('common.loading')}</p>;
  const free = members.filter((m) => !roles.some((r) => r.memberId === m.id));
  return (
    <section className="mx-panel">
      <h3 className="mx-panel-title">{t('proj.roles')} · {project.name}</h3>
      <ul className="mx-list">
        {roles.map((r, i) => (
          <li key={r.memberId}>
            <b>{r.kind === 'agent' ? '🤖 ' : ''}{r.name}</b>
            <select className="mx-select mx-select-sm" value={r.role} aria-label={r.name} onChange={(e) => setRoles(roles.map((x, j) => (j === i ? { ...x, role: e.target.value as RoleRow['role'] } : x)))}>
              {(['maintainer', 'member', 'visitor'] as const).map((x) => <option key={x} value={x}>{t(`role.${x}`)}</option>)}
            </select>
            <button type="button" className="mx-btn mx-btn-ghost mx-btn-sm" onClick={() => setRoles(roles.filter((_, j) => j !== i))}>×</button>
          </li>
        ))}
      </ul>
      <div className="mx-inline-form">
        <select className="mx-select" value={adding} onChange={(e) => setAdding(e.target.value)} aria-label={t('proj.addMember')}>
          <option value="">{t('proj.addMember')}</option>
          {free.map((m) => <option key={m.id} value={m.id}>{m.kind === 'agent' ? '🤖 ' : ''}{m.name}</option>)}
        </select>
        <button type="button" className="mx-btn mx-btn-sm" disabled={!adding} onClick={() => { const m = members.find((x) => x.id === adding)!; setRoles([...roles, { memberId: m.id, name: m.name, kind: m.kind, role: 'member' }]); setAdding(''); }}>{t('common.add')}</button>
        <span className="mx-spacer" />
        <button type="button" className="mx-btn mx-btn-sm mx-btn-primary" onClick={save}>{t('proj.saveRoles')}</button>
      </div>
    </section>
  );
}

/** 三期：记忆 Git 镜像（严格单向）的设置与状态。 */
function Mirror({ project }: { project: Project }) {
  const s = useSession();
  const t = useT();
  const [cfg, setCfg] = useState<MirrorConfig | null>(null);
  const [status, setStatus] = useState<MirrorStatus | null>(null);
  const load = () => s.api.get<{ mirror: MirrorConfig; status: MirrorStatus }>(`/projects/${project.id}/mirror`)
    .then((r) => { setCfg(r.mirror); setStatus(r.status); })
    .catch(() => { setCfg({ mode: 'off', url: null, branch: 'main' }); setStatus(null); });
  useEffect(() => { load(); }, [project.id]);
  const run = async (fn: () => Promise<{ status?: MirrorStatus }>) => {
    try {
      const r = await fn();
      if (r?.status) setStatus(r.status);
      s.notify(t('common.saved'));
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  if (!cfg) return <p className="mx-muted">{t('common.loading')}</p>;
  const save = () => run(() => s.api.put(`/projects/${project.id}/mirror`, { mode: cfg.mode, url: cfg.mode === 'remote' ? (cfg.url ?? '') : null, branch: cfg.branch || 'main' }));
  return (
    <section className="mx-panel">
      <h3 className="mx-panel-title">{t('proj.mirror')} · {project.name}</h3>
      <p className="mx-muted">{t('proj.mirror.hint')}</p>
      <div className="mx-form-grid">
        <Field label={t('proj.mirror.mode')}>
          <select className="mx-select" aria-label={t('proj.mirror.mode')} value={cfg.mode} onChange={(e) => setCfg({ ...cfg, mode: e.target.value as MirrorMode })}>
            {(['off', 'local', 'remote'] as const).map((m) => <option key={m} value={m}>{t(`proj.mirror.mode.${m}`)}</option>)}
          </select>
        </Field>
        {cfg.mode === 'remote' && (
          <Field label={t('proj.mirror.url')}>
            <input className="mx-input" aria-label={t('proj.mirror.url')} value={cfg.url ?? ''} placeholder="git@git.example.com:team/memories.git" onChange={(e) => setCfg({ ...cfg, url: e.target.value })} />
          </Field>
        )}
        {cfg.mode !== 'off' && (
          <Field label={t('proj.mirror.branch')}>
            <input className="mx-input" aria-label={t('proj.mirror.branch')} value={cfg.branch} onChange={(e) => setCfg({ ...cfg, branch: e.target.value })} />
          </Field>
        )}
      </div>
      {status && status.mode !== 'off' && (
        <dl className="mx-kv">
          <dt>{t('proj.mirror.lastCommit')}</dt><dd>{status.lastCommit ? <code>{status.lastCommit.slice(0, 7)}</code> : <span className="mx-muted">{t('proj.mirror.never')}</span>}</dd>
          {status.mode === 'remote' && <><dt>{t('proj.mirror.lastPush')}</dt><dd>{status.lastPushAt ? status.lastPushAt.replace('T', ' ').slice(0, 16) : <span className="mx-muted">{t('proj.mirror.never')}</span>}</dd></>}
          <dt>{t('proj.mirror.queue')}</dt><dd>{t('proj.mirror.pending', { n: status.pending })}</dd>
          {status.lastError && <><dt>{t('proj.mirror.lastError')}</dt><dd><Badge tone="danger">{t('ev.type.mirror-failed')}</Badge> <span className="mx-pre">{status.lastError}</span></dd></>}
        </dl>
      )}
      <div className="mx-inline-form">
        <span className="mx-spacer" />
        {status && status.mode !== 'off' && <button type="button" className="mx-btn mx-btn-sm" onClick={() => run(() => s.api.post(`/projects/${project.id}/mirror/resync`))}>{t('proj.mirror.resync')}</button>}
        <button type="button" className="mx-btn mx-btn-sm mx-btn-primary" onClick={() => save()}>{t('proj.mirror.save')}</button>
      </div>
    </section>
  );
}

/** 项目：新建、编辑、删除（进入回收站 30 天）、成员与项目内角色。 */
export function Projects() {
  const s = useSession();
  const t = useT();
  const [rows, setRows] = useState<Project[] | null>(null);
  const [deleted, setDeleted] = useState<Project[]>([]);
  const [selected, setSelected] = useState<Project | null>(null);
  const [edit, setEdit] = useState<Project | null>(null);
  const [form, setForm] = useState({ code: '', name: '', repoUrl: '', mainBranch: 'main' });
  const load = () => {
    s.api.get<{ projects: Project[] }>('/projects').then((r) => setRows(r.projects)).catch(() => setRows([]));
    s.api.get<{ projects: Project[] }>('/projects?deleted=1').then((r) => setDeleted(r.projects)).catch(() => setDeleted([]));
  };
  useEffect(load, []);
  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      s.notify(t('common.saved'));
      load();
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('proj.title')}</h1></div>
      {rows && (
        <DataTable<Project>
          rows={rows}
          rowKey={(p) => p.id}
          selectedKey={selected?.id}
          onRowClick={(p) => setSelected(p)}
          columns={[
            { key: 'name', header: t('common.name'), render: (p) => edit?.id === p.id
              ? <input className="mx-input" value={edit.name} onClick={(e) => e.stopPropagation()} onChange={(e) => setEdit({ ...edit, name: e.target.value })} aria-label={t('common.name')} />
              : <><b>{p.name}</b>{p.builtin && <> <Badge tone="primary">{t('proj.builtin')}</Badge></>}</> },
            { key: 'code', header: t('proj.code'), render: (p) => <code>{p.code}</code> },
            { key: 'repo', header: t('proj.repo'), render: (p) => edit?.id === p.id
              ? <input className="mx-input" value={edit.repoUrl ?? ''} onClick={(e) => e.stopPropagation()} onChange={(e) => setEdit({ ...edit, repoUrl: e.target.value })} aria-label={t('proj.repo')} />
              : <span className="mx-muted">{p.repoUrl ?? '—'}</span> },
            { key: 'branch', header: t('proj.branch'), render: (p) => edit?.id === p.id
              ? <input className="mx-input" value={edit.mainBranch} onClick={(e) => e.stopPropagation()} onChange={(e) => setEdit({ ...edit, mainBranch: e.target.value })} aria-label={t('proj.branch')} />
              : <code>{p.mainBranch}</code> },
            { key: 'actions', header: '', align: 'right', render: (p) => (
              <div className="mx-row-actions" onClick={(e) => e.stopPropagation()}>
                {edit?.id === p.id
                  ? <button type="button" className="mx-btn mx-btn-sm mx-btn-primary" onClick={() => act(() => s.api.patch(`/projects/${p.id}`, { name: edit.name, repoUrl: edit.repoUrl || null, mainBranch: edit.mainBranch })).then(() => setEdit(null))}>{t('common.save')}</button>
                  : <button type="button" className="mx-btn mx-btn-sm" onClick={() => setEdit(p)}>{t('common.edit')}</button>}
                {!p.builtin && <span title={t('proj.deleteHint')}><ConfirmButton onConfirm={() => act(() => s.api.del(`/projects/${p.id}`))}>{t('common.delete')}</ConfirmButton></span>}
              </div>
            ) },
          ]}
        />
      )}
      <p className="mx-muted">ℹ️ {t('proj.deleteHint')}</p>
      {selected && <Roles project={selected} />}
      {selected && <Mirror project={selected} />}
      <section className="mx-panel">
        <h3 className="mx-panel-title">{t('proj.new')}</h3>
        <div className="mx-form-grid">
          <Field label={t('proj.code')} required><input className="mx-input" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} placeholder="game-client" /></Field>
          <Field label={t('common.name')} required><input className="mx-input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
          <Field label={t('proj.repo')}><input className="mx-input" value={form.repoUrl} onChange={(e) => setForm({ ...form, repoUrl: e.target.value })} /></Field>
          <Field label={t('proj.branch')}><input className="mx-input" value={form.mainBranch} onChange={(e) => setForm({ ...form, mainBranch: e.target.value })} /></Field>
        </div>
        <button type="button" className="mx-btn mx-btn-primary" disabled={!/^[a-zA-Z0-9_-]{1,40}$/.test(form.code) || !form.name.trim()} onClick={() => act(() => s.api.post('/projects', { ...form, repoUrl: form.repoUrl || undefined })).then(() => setForm({ code: '', name: '', repoUrl: '', mainBranch: 'main' }))}>{t('common.add')}</button>
      </section>
      {deleted.length > 0 && (
        <section className="mx-panel">
          <h3 className="mx-panel-title">{t('proj.deleted')}</h3>
          <ul className="mx-list">{deleted.map((p) => <li key={p.id}><b>{p.name}</b><code>{p.code}</code><span className="mx-muted">{p.deletedAt?.slice(0, 10)}</span><button type="button" className="mx-btn mx-btn-sm" onClick={() => act(() => s.api.post(`/projects/${p.id}/restore`))}>{t('common.restore')}</button></li>)}</ul>
        </section>
      )}
    </>
  );
}
