import { useState } from 'react';
import { useT } from '../i18n';

const OPTIONS: { days: number | null; key: string }[] = [
  { days: 1, key: 'fav.days.1' },
  { days: 3, key: 'fav.days.3' },
  { days: 7, key: 'fav.days.7' },
  { days: null, key: 'fav.days.long' },
];

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/**
 * 已收藏条目的推送状态文字：推送中 · 剩余 N 天 / 长期 / 已过期；服务端没给推送信息（旧服务端）时为「已收藏」。
 * 收藏控件与收藏列表的徽标共用。
 */
export function favoritePushStatus(t: Translate, push: { pushUntil?: string | null; pushing?: boolean }, now: Date = new Date()): { text: string; tone: 'neutral' | 'warning' } {
  if (push.pushing === false) return { text: t('fav.expired'), tone: 'neutral' };
  if (push.pushUntil === null) return { text: t('fav.long'), tone: 'warning' };
  if (typeof push.pushUntil === 'string') {
    const left = Math.max(1, Math.ceil((Date.parse(push.pushUntil) - now.getTime()) / 86400000));
    return { text: t('fav.pushing', { n: left }), tone: 'warning' };
  }
  return { text: t('fav.saved'), tone: 'warning' };
}

/** 收藏控件：未收藏 → 选推送有效期；已收藏 → 显示状态，可改有效期或取消收藏。 */
export function FavoriteControl({ favorite, pushUntil, pushing, onSet, onRemove, now }: {
  favorite: boolean;
  pushUntil?: string | null;
  pushing?: boolean;
  onSet(days: number | null): Promise<void>;
  onRemove(): Promise<void>;
  now?: Date;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
      setOpen(false);
    } finally {
      setBusy(false);
    }
  };
  const status = favorite ? favoritePushStatus(t, { pushUntil, pushing }, now) : null;
  return (
    <span className="mx-fav-control">
      {favorite ? (
        <>
          <span className={`mx-fb mx-tone-${status!.tone}`}>★ {status!.text}</span>
          <button type="button" className="mx-btn" disabled={busy} onClick={() => setOpen(!open)}>{t('fav.change')}</button>
          <button type="button" className="mx-btn" disabled={busy} onClick={() => run(onRemove)}>{t('mem.unfavorite')}</button>
        </>
      ) : (
        <button type="button" className="mx-btn" disabled={busy} onClick={() => setOpen(!open)}>☆ {t('mem.favorite')}</button>
      )}
      {open && (
        <span className="mx-fav-menu" role="group" aria-label={t('fav.choose')}>
          <span className="mx-muted">{t('fav.choose')}</span>
          {OPTIONS.map((o) => (
            <button key={o.key} type="button" className={`mx-btn mx-btn-sm${o.days === 7 ? ' mx-btn-primary' : ''}`} disabled={busy} onClick={() => run(() => onSet(o.days))}>{t(o.key)}</button>
          ))}
          <button type="button" className="mx-btn mx-btn-sm mx-btn-ghost" onClick={() => setOpen(false)}>{t('fav.cancel')}</button>
        </span>
      )}
    </span>
  );
}
