import { useEffect, useState } from 'react';
import { useT } from '../i18n';

const KEY = 'matriarch.theme';
type Theme = 'light' | 'dark';

function initial(): Theme {
  try {
    const v = globalThis.localStorage?.getItem(KEY);
    if (v === 'light' || v === 'dark') return v;
  } catch {
    // 忽略
  }
  return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** 浅色/深色切换；写 <html data-theme>。 */
export function ThemeToggle() {
  const t = useT();
  const [theme, setTheme] = useState<Theme>(initial);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      globalThis.localStorage?.setItem(KEY, theme);
    } catch {
      // 忽略
    }
  }, [theme]);
  return (
    <button type="button" className="mx-btn mx-btn-ghost mx-icon-btn" title={t('theme.toggle')} aria-label={t('theme.toggle')} onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
      {theme === 'dark' ? '☀' : '☾'}
    </button>
  );
}
