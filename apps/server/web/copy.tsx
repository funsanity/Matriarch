import { useEffect, useRef, useState } from 'react';
import { useT } from '@matriarch/shared/ui';

/** 旧式复制：隐藏 textarea + select + execCommand('copy')。非安全上下文（http://192.168.x.x）里 navigator.clipboard 不存在，只能靠它。 */
function legacyCopy(text: string): boolean {
  const prev = document.activeElement as HTMLElement | null;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.setAttribute('aria-hidden', 'true');
  Object.assign(ta.style, { position: 'fixed', top: '0', left: '0', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none' });
  document.body.appendChild(ta);
  let ok = false;
  try {
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    ta.remove();
    prev?.focus?.();
  }
  return ok;
}

/** 复制文字：先用 navigator.clipboard（只在 HTTPS / localhost 可用），不可用或被拒绝时退回 execCommand。返回是否成功。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 被拒绝（权限、非安全上下文等）：走旧式复制
  }
  return legacyCopy(text);
}

/** 在页面上选中某个元素的文字，便于用户手动 Ctrl+C / ⌘C。 */
export function selectElementText(el: HTMLElement): void {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  sel.removeAllRanges();
  sel.addRange(range);
}

/** 一段可复制的文字 + 复制按钮。复制成功显示「已复制」；都失败时选中文字并提示手动复制。 */
export function CopyField({ text, label, codeClassName = 'mx-token' }: { text: string; label?: string; codeClassName?: string }) {
  const t = useT();
  const [state, setState] = useState<'idle' | 'copied' | 'manual'>('idle');
  const codeRef = useRef<HTMLElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => setState('idle'), [text]);
  const copy = async () => {
    clearTimeout(timer.current);
    if (await copyText(text)) {
      setState('copied');
      timer.current = setTimeout(() => setState('idle'), 2000);
    } else {
      if (codeRef.current) selectElementText(codeRef.current);
      setState('manual');
    }
  };
  return (
    <>
      <div className="mx-token-row">
        <code ref={codeRef} className={codeClassName}>{text}</code>
        <button type="button" className="mx-btn mx-btn-sm mx-btn-primary" aria-label={label} onClick={copy}>{state === 'copied' ? t('common.copied') : t('common.copy')}</button>
      </div>
      {state === 'manual' && <p className="mx-hint mx-tone-warning mx-copy-manual" role="status">{t('common.copyManual')}</p>}
    </>
  );
}
