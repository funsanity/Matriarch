import { useEffect, useRef, useState } from 'react';
import { installCommands, isInstallName } from '@matriarch/shared/install';
import { Badge, useT } from '@matriarch/shared/ui';

/** GET /api/v1/install-info */
export interface InstallInfo {
  version: string;
  serverUrl: string;
  platforms: { key: string; file: string; available: boolean; size: number | null }[];
  commands: { unix: string; windows: string };
}

function CopyRow({ label, command, copyLabel }: { label: string; command: string; copyLabel: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // 剪贴板不可用（非 HTTPS 的局域网地址常见）：命令可全选手动复制
    }
  };
  return (
    <div className="mx-install-row">
      <span className="mx-install-label">{label}</span>
      <div className="mx-token-row">
        <code className="mx-token mx-install-cmd">{command}</code>
        <button type="button" className="mx-btn mx-btn-sm mx-btn-primary" aria-label={copyLabel} onClick={copy}>{copied ? t('common.copied') : t('common.copy')}</button>
      </div>
    </div>
  );
}

function Commands({ unix, windows }: { unix: string; windows: string }) {
  const t = useT();
  return (
    <>
      <CopyRow label={t('mb.install.unix')} command={unix} copyLabel={t('mb.install.copyUnix')} />
      <CopyRow label={t('mb.install.windows')} command={windows} copyLabel={t('mb.install.copyWindows')} />
    </>
  );
}

/** 成员页「员工安装」卡片：两条一键安装命令、各平台员工端是否可下载、停止与卸载方法。 */
export function InstallCard({ info, error }: { info: InstallInfo | null; error: string | null }) {
  const t = useT();
  const title = t('mb.install.title');
  const missing = info?.platforms.filter((p) => !p.available).map((p) => p.key) ?? [];
  return (
    <section className="mx-panel mx-install-card" aria-label={title}>
      <h3 className="mx-panel-title">{title}</h3>
      <p className="mx-muted">{t('mb.install.intro')}</p>
      {error && <p className="mx-hint mx-tone-warning">{t('mb.install.loadFailed', { error })}</p>}
      {info && (
        <>
          <Commands {...info.commands} />
          <p className="mx-muted">{t('mb.install.perMember')}</p>
          <div className="mx-chips">
            <span className="mx-chips-label">{t('mb.install.platforms')}</span>
            {info.platforms.map((p) => (
              <Badge key={p.key} tone={p.available ? 'success' : 'danger'}>{`${p.key} · ${p.available ? t('mb.install.available') : t('mb.install.unavailable')}`}</Badge>
            ))}
          </div>
          {missing.length > 0 && <p className="mx-hint mx-tone-warning">⚠️ {t('mb.install.missing', { list: missing.join('、') })}</p>}
        </>
      )}
      <ul className="mx-install-ops">
        <li>{t('mb.install.stop')}：<code>matriarch pause</code>（{t('mb.install.resume')}：<code>matriarch resume</code>）</li>
        <li>{t('mb.install.uninstall')}：<code>matriarch self-uninstall</code></li>
      </ul>
    </section>
  );
}

/** 某个人类成员的一键安装命令（账号名合规时预填 ?name=）。 */
export function MemberInstallPanel({ name, serverUrl, onClose }: { name: string; serverUrl: string; onClose(): void }) {
  const t = useT();
  const title = t('mb.install.forMember', { name });
  const cmds = installCommands(serverUrl, name);
  const ref = useRef<HTMLElement>(null);
  // 面板在成员列表上方：点了列表里靠下的成员时滚动过来
  useEffect(() => { ref.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }); }, [name]);
  return (
    <section ref={ref} className="mx-panel mx-install-card" aria-label={title}>
      <div className="mx-panel-title">{title}<span className="mx-spacer" /><button type="button" className="mx-btn mx-btn-ghost mx-btn-sm" onClick={onClose}>{t('common.close')}</button></div>
      {!isInstallName(name) && <p className="mx-hint mx-tone-warning">{t('mb.install.nameNotPrefilled', { name })}</p>}
      <Commands {...cmds} />
    </section>
  );
}
