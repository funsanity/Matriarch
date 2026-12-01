import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { can } from '@matriarch/shared/permissions';
import type { Id, Member, MemoryType, Permission, RoleName } from '@matriarch/shared/types';
import { AppShell, I18nProvider, LangSwitch, Router, ThemeToggle, useRoute, useT, type Lang, type NavItem } from '@matriarch/shared/ui';
import { errorText, type LocalClient } from './api';
import { Capture } from './pages/Capture';
import { Favorites } from './pages/Favorites';
import { Home } from './pages/Home';
import { Inbox } from './pages/Inbox';
import { MyMemories } from './pages/MyMemories';
import { MySettings } from './pages/MySettings';
import { Personal } from './pages/Personal';
import { ProjectMemories } from './pages/ProjectMemories';
import { Reads } from './pages/Reads';
import { RuleHits } from './pages/RuleHits';
import { Search } from './pages/Search';

export interface LocalContextInfo {
  project: string;
  repoRoot: string;
  projectId: Id | null;
  profile: { name: string; kind: 'human' | 'agent'; server: string; memberId?: Id };
}

export interface LocalSession {
  client: LocalClient;
  ctx: LocalContextInfo;
  /** 服务端可达时的身份信息；离线为 null。 */
  me: Member | null;
  roles: { projectId: Id; role: RoleName | null }[];
  ownedAgents: Member[];
  types: MemoryType[];
  languages: { id: Id; name: string }[];
  projectId: Id;
  offline: boolean;
  isHuman: boolean;
  can(perm: Permission): boolean;
  inboxCount: number;
  refreshInbox(): void;
  notify(message: string, tone?: 'success' | 'danger'): void;
}

const Ctx = createContext<LocalSession | null>(null);
export function useLocal(): LocalSession {
  const s = useContext(Ctx);
  if (!s) throw new Error('useLocal outside provider');
  return s;
}

function pages(t: (k: string) => string, s: LocalSession): { key: string; path: string; label: string; group?: string; render(): ReactNode; badge?: number }[] {
  const mine = t('local.group.mine');
  const team = t('local.group.team');
  return [
    { key: 'home', path: '/', label: t('nav.home'), render: () => <Home /> },
    { key: 'capture', path: '/capture', label: t('nav.capture'), group: mine, render: () => <Capture /> },
    { key: 'mine', path: '/mine', label: t('nav.mine'), group: mine, render: () => <MyMemories /> },
    { key: 'favorites', path: '/favorites', label: t('nav.favorites'), group: mine, render: () => <Favorites /> },
    { key: 'personal', path: '/personal', label: t('nav.personal'), group: mine, render: () => <Personal /> },
    { key: 'inbox', path: '/inbox', label: t('nav.inbox'), group: mine, render: () => <Inbox />, badge: s.inboxCount },
    { key: 'settings', path: '/settings', label: t('nav.mySettings'), group: mine, render: () => <MySettings /> },
    { key: 'project', path: '/project', label: t('nav.projectMemories'), group: team, render: () => <ProjectMemories /> },
    { key: 'search', path: '/search', label: t('nav.search'), group: team, render: () => <Search /> },
    { key: 'reads', path: '/reads', label: t('nav.reads'), group: team, render: () => <Reads /> },
    { key: 'rule-hits', path: '/rule-hits', label: t('nav.ruleHits'), group: team, render: () => <RuleHits /> },
  ];
}

function AdminLink() {
  const s = useLocal();
  const t = useT();
  if (!s.isHuman || !(s.can('event.resolve') || s.me?.isAdmin)) return null;
  const open = async () => {
    try {
      const r = await s.client.local.post<{ url: string }>('/handoff', { to: '/' });
      window.open(r.url, '_blank', 'noopener');
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  return <button type="button" className="mx-btn mx-btn-sm" onClick={open}>{t('admin.open')} ↗</button>;
}

function Shell() {
  const s = useLocal();
  const t = useT();
  const { path, navigate } = useRoute();
  const defs = pages(t, s);
  const current = defs.find((p) => p.path === path) ?? defs.find((p) => p.path !== '/' && path.startsWith(p.path)) ?? defs[0]!;
  const nav: NavItem[] = defs.map((p) => ({ key: p.key, label: p.label, group: p.group, href: p.path, active: p === current, badge: p.badge, onClick: () => navigate(p.path) }));
  const top = (
    <>
      <span className="mx-ctx-chip" title={s.ctx.repoRoot}>📁 {s.ctx.project}</span>
      <span className={`mx-badge mx-tone-${s.offline ? 'warning' : 'success'}`}>{s.offline ? t('local.offline') : t('local.connected')}</span>
      <AdminLink />
      <LangSwitch />
      <ThemeToggle />
      <span className="mx-account" title={s.isHuman ? t('local.humanIdentity') : t('local.agentIdentity')}>
        <span className={`mx-avatar${s.isHuman ? '' : ' is-agent'}`} aria-hidden="true">{s.isHuman ? (s.me?.name ?? s.ctx.profile.name).slice(0, 1).toUpperCase() : '🤖'}</span>
        {s.me?.name ?? s.ctx.profile.name}
      </span>
    </>
  );
  return <AppShell nav={nav} topRight={top} subtitle={t('local.subtitle')}>{current.render()}</AppShell>;
}

function Toasts({ items }: { items: { id: number; message: string; tone: string }[] }) {
  return <div className="mx-toasts" aria-live="polite">{items.map((x) => <div key={x.id} className={`mx-toast mx-tone-${x.tone}`}>{x.message}</div>)}</div>;
}

function Loader({ client }: { client: LocalClient }) {
  const t = useT();
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; base: Omit<LocalSession, 'client' | 'can' | 'notify' | 'inboxCount' | 'refreshInbox'> }>({ kind: 'loading' });
  const [inboxCount, setInboxCount] = useState(0);
  const [toasts, setToasts] = useState<{ id: number; message: string; tone: string }[]>([]);

  const refreshInbox = useCallback(() => {
    client.local.get<{ items: unknown[] }>('/inbox').then((r) => setInboxCount(r.items.length)).catch(() => {});
  }, [client]);

  useEffect(() => {
    (async () => {
      try {
        const ctx = await client.local.get<LocalContextInfo>('/context');
        let me: Member | null = null;
        let roles: LocalSession['roles'] = [];
        let ownedAgents: Member[] = [];
        let types: MemoryType[] = [];
        let languages: { id: Id; name: string }[] = [];
        let offline = false;
        try {
          const r = await client.server.get('/me');
          me = r.member;
          roles = r.roles;
          ownedAgents = r.ownedAgents ?? [];
          [types, languages] = await Promise.all([client.server.get('/types').then((x) => x.types), client.server.get('/languages').then((x) => x.languages)]);
        } catch {
          offline = true;
        }
        setState({ kind: 'ready', base: { ctx, me, roles, ownedAgents, types, languages, offline, projectId: ctx.projectId ?? '', isHuman: (me?.kind ?? ctx.profile.kind) === 'human' } });
      } catch (err) {
        setState({ kind: 'error', message: (err as { status?: number })?.status === 403 ? t('local.noToken') : errorText(err) });
      }
    })();
    refreshInbox();
  }, [client]);

  const notify = useCallback((message: string, tone: 'success' | 'danger' = 'success') => {
    const id = Date.now() + Math.random();
    setToasts((xs) => [...xs, { id, message, tone }]);
    setTimeout(() => setToasts((xs) => xs.filter((x) => x.id !== id)), 4000);
  }, []);

  const session = useMemo<LocalSession | null>(() => {
    if (state.kind !== 'ready') return null;
    const b = state.base;
    return {
      ...b,
      client,
      inboxCount,
      refreshInbox,
      notify,
      can: (perm) => (b.me ? can(b.me, perm, b.roles.find((r) => r.projectId === b.projectId)?.role ?? null) : false),
    };
  }, [state, client, inboxCount, refreshInbox, notify]);

  if (state.kind === 'loading') return <div className="mx-center mx-muted">{t('common.loading')}</div>;
  if (state.kind === 'error') return <div className="mx-center"><p>{state.message}</p></div>;
  return (
    <Ctx.Provider value={session}>
      <Shell />
      <Toasts items={toasts} />
    </Ctx.Provider>
  );
}

/** 客户端本地网页根组件。 */
export function App({ client, lang }: { client: LocalClient; lang?: Lang }) {
  return (
    <I18nProvider lang={lang}>
      <Router>
        <Loader client={client} />
      </Router>
    </I18nProvider>
  );
}
