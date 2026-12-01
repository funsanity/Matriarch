import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { can } from '@matriarch/shared/permissions';
import type { Id, Member, MemoryType, Permission, RoleName } from '@matriarch/shared/types';
import { AppShell, Banner, I18nProvider, LangSwitch, ThemeToggle, useT, type Lang, type NavItem } from '@matriarch/shared/ui';
import { HttpError, qs, type Api } from './api';
import { Router, useRoute } from './router';
import { Audit } from './pages/Audit';
import { Events } from './pages/Events';
import { Languages } from './pages/Languages';
import { Members } from './pages/Members';
import { Models } from './pages/Models';
import { Notifications } from './pages/Notifications';
import { Projects } from './pages/Projects';
import { Settings } from './pages/Settings';
import { Types } from './pages/Types';
import { Home } from './pages/Home';
import { Login } from './pages/Login';
import { Memories } from './pages/Memories';
import { Ranking } from './pages/Ranking';
import { Reads } from './pages/Reads';
import { RecycleBin } from './pages/RecycleBin';
import { ReviewCenter } from './pages/ReviewCenter';
import { SpotChecks } from './pages/SpotChecks';
import { Briefs } from './pages/Briefs';
import { CuratorCommand } from './pages/CuratorCommand';
import { Transfer } from './pages/Transfer';

export interface ProjectView { id: Id; code: string; name: string; builtin: boolean }
export interface RoleView { projectId: Id; code: string; name: string; role: RoleName | null }

export interface Session {
  api: Api;
  me: Member;
  roles: RoleView[];
  ownedAgents: Member[];
  projects: ProjectView[];
  projectId: Id;
  setProjectId(id: Id): void;
  aiPaused: boolean;
  setAiPaused(v: boolean): void;
  types: MemoryType[];
  languages: { id: Id; name: string }[];
  can(perm: Permission, projectId?: Id | null): boolean;
  notify(message: string, tone?: 'success' | 'danger'): void;
  logout(): void;
}

const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
  const s = useContext(SessionContext);
  if (!s) throw new Error('useSession outside SessionContext');
  return s;
}

/** 把接口错误翻译成一句人话。 */
export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  return String(err);
}

const PROJECT_KEY = 'matriarch.admin.project';
function storedProject(): string | null {
  try {
    return globalThis.localStorage?.getItem(PROJECT_KEY) ?? null;
  } catch {
    return null;
  }
}

export type PageDef = { key: string; path: string; label: string; group?: string; visible(s: Session): boolean; render(): ReactNode };

function pages(t: (k: string) => string): PageDef[] {
  const always = () => true;
  return [
    { key: 'home', path: '/', label: t('nav.home'), visible: always, render: () => <Home /> },
    { key: 'memories', path: '/memories', label: t('nav.memories'), visible: always, render: () => <Memories /> },
    { key: 'ranking', path: '/ranking', label: t('nav.ranking'), visible: always, render: () => <Ranking /> },
    { key: 'events', path: '/events', label: t('nav.events'), visible: (s) => s.can('event.resolve', s.projectId), render: () => <Events /> },
    { key: 'reviews', path: '/reviews', label: t('nav.reviews'), visible: (s) => s.can('event.resolve', s.projectId), render: () => <ReviewCenter /> },
    { key: 'spot-checks', path: '/spot-checks', label: t('nav.spotChecks'), visible: (s) => s.me.kind === 'human' && s.can('event.resolve', s.projectId), render: () => <SpotChecks /> },
    { key: 'curator', path: '/curator', label: t('nav.curator'), visible: (s) => s.can('event.resolve', s.projectId), render: () => <CuratorCommand /> },
    { key: 'briefs', path: '/briefs', label: t('nav.briefs'), visible: (s) => s.can('event.resolve', s.projectId), render: () => <Briefs /> },
    { key: 'reads', path: '/reads', label: t('nav.reads'), group: t('nav.group.team'), visible: always, render: () => <Reads /> },
    { key: 'projects', path: '/projects', label: t('nav.projects'), group: t('nav.group.team'), visible: (s) => s.can('admin.projects'), render: () => <Projects /> },
    { key: 'members', path: '/members', label: t('nav.members'), group: t('nav.group.team'), visible: (s) => s.can('admin.members'), render: () => <Members /> },
    { key: 'types', path: '/types', label: t('nav.types'), group: t('nav.group.system'), visible: (s) => s.can('admin.catalog'), render: () => <Types /> },
    { key: 'languages', path: '/languages', label: t('nav.languages'), group: t('nav.group.system'), visible: (s) => s.can('admin.catalog'), render: () => <Languages /> },
    { key: 'models', path: '/models', label: t('nav.models'), group: t('nav.group.system'), visible: (s) => s.can('admin.models'), render: () => <Models /> },
    { key: 'notifications', path: '/notifications', label: t('nav.notifications'), group: t('nav.group.system'), visible: (s) => s.can('admin.settings'), render: () => <Notifications /> },
    { key: 'settings', path: '/settings', label: t('nav.settings'), group: t('nav.group.system'), visible: (s) => s.can('admin.settings'), render: () => <Settings /> },
    { key: 'transfer', path: '/transfer', label: t('nav.transfer'), group: t('nav.group.system'), visible: (s) => s.me.kind === 'human' && s.can('admin.settings'), render: () => <Transfer /> },
    { key: 'audit', path: '/audit', label: t('nav.audit'), group: t('nav.group.system'), visible: (s) => s.can('admin.settings'), render: () => <Audit /> },
    { key: 'recycle', path: '/recycle', label: t('nav.recycle'), group: t('nav.group.system'), visible: (s) => s.can('memory.delete', s.projectId), render: () => <RecycleBin /> },
  ];
}

function AiControl() {
  const s = useSession();
  const t = useT();
  const [busy, setBusy] = useState(false);
  if (!s.can('admin.settings')) {
    return <span className={`mx-badge mx-tone-${s.aiPaused ? 'warning' : 'success'}`}>{s.aiPaused ? t('banner.aiPaused') : t('ai.running')}</span>;
  }
  if (s.aiPaused) return <span className="mx-badge mx-tone-warning">{t('banner.aiPaused')}</span>;
  const pause = async () => {
    setBusy(true);
    try {
      await s.api.post('/ai/pause');
      s.setAiPaused(true);
    } catch (err) {
      s.notify(errorText(err), 'danger');
    } finally {
      setBusy(false);
    }
  };
  return (
    <button type="button" className="mx-btn mx-btn-sm mx-btn-danger mx-ai-pause" disabled={busy} onClick={pause} title={t('ai.pausedHint')}>
      <span className="mx-dot mx-dot-live" aria-hidden="true" />
      {t('ai.pause')}
    </button>
  );
}

function PausedBanner() {
  const s = useSession();
  const t = useT();
  if (!s.aiPaused) return null;
  const unpause = async () => {
    try {
      await s.api.post('/ai/unpause');
      s.setAiPaused(false);
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  return (
    <Banner
      tone="danger"
      action={s.can('ai.unpause') ? <button type="button" className="mx-btn mx-btn-sm" onClick={unpause}>{t('ai.unpause')}</button> : <span className="mx-muted">{t('ai.unpauseHumanOnly')}</span>}
    >
      {t('banner.aiPaused')} — {t('ai.pausedHint')}
    </Banner>
  );
}

/** 账号菜单：点头像展开，可修改密码；仍在用默认密码时头像带提醒点，菜单里给出提示（不强制）。 */
function AccountMenu() {
  const s = useSession();
  const t = useT();
  const [open, setOpen] = useState(false);
  const [oldPassword, setOld] = useState('');
  const [newPassword, setNew] = useState('');
  const [changed, setChanged] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const isDefault = s.me.usingDefaultPassword && !changed;
  const human = s.me.kind !== 'agent';
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await s.api.post('/auth/password', { oldPassword, newPassword });
      setChanged(true);
      setOld('');
      setNew('');
      setOpen(false);
      s.notify(t('password.done'));
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  return (
    <div className="mx-account-wrap" ref={ref}>
      <button
        type="button" className="mx-account" aria-haspopup="dialog" aria-expanded={open}
        title={isDefault ? t('password.hint') : s.me.kind === 'agent' ? 'Agent' : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="mx-avatar" aria-hidden="true">
          {s.me.name.slice(0, 1).toUpperCase()}
          {isDefault && <span className="mx-avatar-alert" />}
        </span>
        {s.me.name}
      </button>
      {open && (
        <div className="mx-account-pop" role="dialog" aria-label={t('top.changePassword')}>
          {isDefault && <p className="mx-account-warn">{t('password.banner')}</p>}
          {human && (
            <form className="mx-account-form" onSubmit={submit}>
              <strong>{t('top.changePassword')}</strong>
              <input className="mx-input" type="password" autoComplete="current-password" placeholder={t('password.old')} value={oldPassword} onChange={(e) => setOld(e.target.value)} />
              <input className="mx-input" type="password" autoComplete="new-password" placeholder={t('password.new')} value={newPassword} onChange={(e) => setNew(e.target.value)} />
              <button type="submit" className="mx-btn mx-btn-sm mx-btn-primary" disabled={newPassword.length < 4}>{t('common.save')}</button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}

function TopRight() {
  const s = useSession();
  const t = useT();
  const { navigate } = useRoute();
  const [q, setQ] = useState('');
  return (
    <>
      <select className="mx-select mx-top-project" aria-label={t('top.project')} value={s.projectId} onChange={(e) => s.setProjectId(e.target.value)}>
        {s.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <form className="mx-top-search" onSubmit={(e) => { e.preventDefault(); navigate(`/memories${qs({ q })}`); }}>
        <input className="mx-input" type="search" placeholder={t('top.searchPlaceholder')} value={q} onChange={(e) => setQ(e.target.value)} aria-label={t('common.search')} />
      </form>
      <AiControl />
      <LangSwitch />
      <ThemeToggle />
      <AccountMenu />
      <button type="button" className="mx-btn mx-btn-ghost mx-btn-sm" onClick={s.logout}>{t('top.logout')}</button>
    </>
  );
}

function Shell() {
  const s = useSession();
  const t = useT();
  const { path, navigate } = useRoute();
  const defs = pages(t).filter((p) => p.visible(s));
  const current = defs.find((p) => p.path === path) ?? defs.find((p) => p.path !== '/' && path.startsWith(p.path)) ?? defs[0]!;
  const [pending, setPending] = useState(0);
  useEffect(() => {
    if (!s.can('event.resolve', s.projectId)) return;
    s.api.get<{ events: unknown[] }>(`/events${qs({ project: s.projectId })}`).then((r) => setPending(r.events.length)).catch(() => setPending(0));
  }, [s.projectId, path]);
  const nav: NavItem[] = defs.map((p) => ({
    key: p.key, label: p.label, group: p.group, href: p.path, active: p === current, onClick: () => navigate(p.path), badge: p.key === 'events' ? pending : undefined,
  }));
  return (
    <AppShell nav={nav} topRight={<TopRight />} banner={<PausedBanner />} subtitle={t('nav.admin')}>
      {current.render()}
    </AppShell>
  );
}

function Toasts({ items }: { items: { id: number; message: string; tone: string }[] }) {
  return (
    <div className="mx-toasts" aria-live="polite">
      {items.map((x) => <div key={x.id} className={`mx-toast mx-tone-${x.tone}`}>{x.message}</div>)}
    </div>
  );
}

function SessionLoader({ api }: { api: Api }) {
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'login' } | { kind: 'error'; message: string } | { kind: 'ready'; data: Omit<Session, 'api' | 'setProjectId' | 'setAiPaused' | 'can' | 'notify' | 'logout' | 'projectId' | 'aiPaused'> & { aiPaused: boolean } }>({ kind: 'loading' });
  const [projectId, setProjectIdState] = useState<Id>('');
  const [aiPaused, setAiPaused] = useState(false);
  const [toasts, setToasts] = useState<{ id: number; message: string; tone: string }[]>([]);
  const t = useT();

  const load = useCallback(async () => {
    try {
      const me = await api.get('/me');
      const [projects, settings, types, languages] = await Promise.all([
        api.get('/projects'), api.get('/settings').catch(() => ({ settings: { aiPaused: false } })), api.get('/types'), api.get('/languages'),
      ]);
      const list: ProjectView[] = projects.projects;
      const stored = storedProject();
      const firstOwn = list.find((p) => !p.builtin) ?? list[0];
      setProjectIdState(list.some((p) => p.id === stored) ? stored! : firstOwn?.id ?? '');
      setAiPaused(!!settings.settings.aiPaused);
      setState({ kind: 'ready', data: { me: me.member, roles: me.roles, ownedAgents: me.ownedAgents, projects: list, types: types.types, languages: languages.languages, aiPaused: !!settings.settings.aiPaused } });
    } catch (err) {
      if (err instanceof HttpError ? err.status === 401 : (err as any)?.status === 401) setState({ kind: 'login' });
      else setState({ kind: 'error', message: errorText(err) });
    }
  }, [api]);

  useEffect(() => {
    load();
  }, [load]);

  const notify = useCallback((message: string, tone: 'success' | 'danger' = 'success') => {
    const id = Date.now() + Math.random();
    setToasts((xs) => [...xs, { id, message, tone }]);
    setTimeout(() => setToasts((xs) => xs.filter((x) => x.id !== id)), 4000);
  }, []);

  const session = useMemo<Session | null>(() => {
    if (state.kind !== 'ready') return null;
    const d = state.data;
    return {
      ...d,
      api,
      projectId,
      aiPaused,
      setAiPaused,
      setProjectId: (id) => {
        setProjectIdState(id);
        try {
          globalThis.localStorage?.setItem(PROJECT_KEY, id);
        } catch {
          // 忽略
        }
      },
      can: (perm, pid) => can(d.me, perm, pid ? d.roles.find((r) => r.projectId === pid)?.role ?? null : null),
      notify,
      logout: () => {
        api.post('/auth/logout').finally(() => setState({ kind: 'login' }));
      },
    };
  }, [state, projectId, aiPaused, api, notify]);

  if (state.kind === 'loading') return <div className="mx-center mx-muted">{t('common.loading')}</div>;
  if (state.kind === 'login') return <Login api={api} onDone={load} />;
  if (state.kind === 'error') return <div className="mx-center"><p>{t('common.error')}：{state.message}</p><button type="button" className="mx-btn" onClick={load}>{t('common.retry')}</button></div>;
  return (
    <SessionContext.Provider value={session}>
      <Shell />
      <Toasts items={toasts} />
    </SessionContext.Provider>
  );
}

/** 管理后台根组件。 */
export function App({ api, lang }: { api: Api; lang?: Lang }) {
  return (
    <I18nProvider lang={lang}>
      <Router>
        <SessionLoader api={api} />
      </Router>
    </I18nProvider>
  );
}
