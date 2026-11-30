import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode, type MouseEvent } from 'react';

interface Route { path: string; query: URLSearchParams; navigate(to: string, opts?: { replace?: boolean }): void }
const RouterContext = createContext<Route>({ path: '/', query: new URLSearchParams(), navigate: () => {} });

const current = () => ({ path: window.location.pathname || '/', search: window.location.search });

/** 离开确认：页面有未保存的改动时登记提示语；站内跳转先确认，关闭 / 刷新标签页由浏览器提示。 */
const leaveGuards = new Set<{ message: string }>();

export function useLeaveGuard(message: string | null): void {
  useEffect(() => {
    if (!message) return;
    const guard = { message };
    const beforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = message; };
    leaveGuards.add(guard);
    window.addEventListener('beforeunload', beforeUnload);
    return () => { leaveGuards.delete(guard); window.removeEventListener('beforeunload', beforeUnload); };
  }, [message]);
}

const mayLeave = () => [...leaveGuards].every((g) => window.confirm(g.message));

/** 基于 History API 的极简路由（服务端对前端路径回落到 index.html）。 */
export function Router({ children }: { children: ReactNode }) {
  const [loc, setLoc] = useState(current);
  useEffect(() => {
    const on = () => setLoc(current());
    window.addEventListener('popstate', on);
    return () => window.removeEventListener('popstate', on);
  }, []);
  const navigate = useCallback((to: string, opts?: { replace?: boolean }) => {
    // 只在换页面时确认；同页改查询参数（筛选、分页）不算离开
    if (new URL(to, window.location.href).pathname !== window.location.pathname && !mayLeave()) return;
    if (opts?.replace) window.history.replaceState(null, '', to);
    else window.history.pushState(null, '', to);
    setLoc(current());
  }, []);
  const value = useMemo(() => ({ path: loc.path, query: new URLSearchParams(loc.search), navigate }), [loc, navigate]);
  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>;
}

export const useRoute = () => useContext(RouterContext);

export function Link({ to, children, className }: { to: string; children: ReactNode; className?: string }) {
  const { navigate } = useRoute();
  const click = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(to);
  };
  return <a href={to} className={className} onClick={click}>{children}</a>;
}
