import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import zh from '../i18n/zh.json';
import en from '../i18n/en.json';

export type Lang = 'zh' | 'en';
type Dict = Record<string, string>;
const DICTS: Record<Lang, Dict> = { zh, en };
const STORAGE_KEY = 'matriarch.lang';

/** 额外文案（各页面可注册自己的键，键集合也须中英一致）。 */
export function registerMessages(lang: Lang, messages: Dict): void {
  Object.assign(DICTS[lang], messages);
}

const isDev = () => typeof process === 'undefined' || process.env?.NODE_ENV !== 'production';

export function translate(lang: Lang, key: string, vars?: Record<string, string | number>): string {
  const raw = DICTS[lang][key];
  if (raw === undefined) {
    if (isDev()) console.warn(`[i18n] 缺少文案键 "${key}"（${lang}）`);
    return key;
  }
  return vars ? raw.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : raw;
}

type T = (key: string, vars?: Record<string, string | number>) => string;
interface Ctx { lang: Lang; setLang(l: Lang): void; t: T }

const I18nContext = createContext<Ctx>({ lang: 'zh', setLang: () => {}, t: (k, v) => translate('zh', k, v) });

function storedLang(): Lang | null {
  try {
    const v = globalThis.localStorage?.getItem(STORAGE_KEY);
    return v === 'zh' || v === 'en' ? v : null;
  } catch {
    return null;
  }
}

/** 默认中文；lang 显式给出时以它为初始值，否则读本地偏好。 */
export function I18nProvider({ lang, children }: { lang?: Lang; children: ReactNode }) {
  const [current, setCurrent] = useState<Lang>(lang ?? storedLang() ?? 'zh');
  const setLang = useCallback((l: Lang) => {
    setCurrent(l);
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, l);
    } catch {
      // 隐私模式等：只在本次会话生效
    }
    if (typeof document !== 'undefined') document.documentElement.lang = l === 'zh' ? 'zh-CN' : 'en';
  }, []);
  const value = useMemo<Ctx>(() => ({ lang: current, setLang, t: (k, v) => translate(current, k, v) }), [current, setLang]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useT(): T {
  return useContext(I18nContext).t;
}

export function useLang(): [Lang, (l: Lang) => void] {
  const c = useContext(I18nContext);
  return [c.lang, c.setLang];
}

/** 中英切换按钮：显示目标语言名。 */
export function LangSwitch() {
  const [lang, setLang] = useLang();
  const t = useT();
  return (
    <button type="button" className="mx-btn mx-btn-ghost mx-lang" onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')} title={t('lang.switch')}>
      <span aria-hidden="true" className="mx-lang-icon">文A</span>
      {t('lang.switch')}
    </button>
  );
}
