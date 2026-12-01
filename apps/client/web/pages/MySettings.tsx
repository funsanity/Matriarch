import { useEffect, useState } from 'react';
import { minTier, TIER_ORDER, type Id, type SearchTier } from '@matriarch/shared/types';
import { useT } from '@matriarch/shared/ui';
import { errorText } from '../api';
import { useLocal } from '../app';

interface TierInfo { cap: SearchTier; tier: SearchTier; effective: SearchTier; followsOwner: boolean }
interface MeData { member: { id: Id; name: string; kind: 'human' | 'agent' }; searchTier?: TierInfo; ownedAgents?: { id: Id; name: string; searchTier?: TierInfo }[] }

const TIERS: SearchTier[] = ['off', 'split', 'agent'];
const upTo = (cap: SearchTier) => TIERS.filter((x) => TIER_ORDER[x] <= TIER_ORDER[cap]);

/** 我的设置：检索档位（自己 + 名下 Agent）。新会话生效。 */
export function MySettings() {
  const s = useLocal();
  const t = useT();
  const [me, setMe] = useState<MeData | null>(null);
  const [own, setOwn] = useState<SearchTier>('off');
  /** Agent id → 档位；'' = 跟随负责人 */
  const [agents, setAgents] = useState<Record<Id, SearchTier | ''>>({});
  const [saving, setSaving] = useState(false);

  const apply = (r: MeData) => {
    setMe(r);
    setOwn(r.searchTier?.tier ?? 'off');
    setAgents(Object.fromEntries((r.ownedAgents ?? []).map((a) => [a.id, a.searchTier?.followsOwner === false ? a.searchTier.tier : ''])));
  };
  useEffect(() => {
    if (s.offline) return;
    s.client.server.get<MeData>('/me').then(apply).catch((e) => s.notify(errorText(e), 'danger'));
  }, []);

  if (s.offline) return <><div className="mx-page-head"><h1 className="mx-page-title">{t('mySet.title')}</h1></div><p className="mx-muted">{t('mySet.offline')}</p></>;
  if (!me) return <p className="mx-muted">{t('common.loading')}</p>;

  const info = me.searchTier;
  const isHuman = me.member.kind === 'human';
  const agentList = me.ownedAgents ?? [];
  const initial = (a: { searchTier?: TierInfo }) => (a.searchTier?.followsOwner === false ? a.searchTier.tier : '');
  const dirty = (isHuman && info && own !== info.tier) || agentList.some((a) => a.searchTier && agents[a.id] !== initial(a));
  const save = async () => {
    if (saving) return;
    setSaving(true);
    try {
      if (isHuman && info && own !== info.tier) await s.client.server.put('/me/search-tier', { tier: own });
      for (const a of agentList) {
        if (a.searchTier && agents[a.id] !== initial(a)) await s.client.server.put('/me/search-tier', { tier: agents[a.id] === '' ? null : agents[a.id], agentId: a.id });
      }
      s.notify(t('mySet.saved'));
      apply(await s.client.server.get<MeData>('/me'));
    } catch (e) {
      s.notify(errorText(e), 'danger');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="mx-page-head">
        <h1 className="mx-page-title">{t('mySet.title')}</h1>
        <span className="mx-spacer" />
        <button type="button" className="mx-btn mx-btn-primary" disabled={!dirty || saving} onClick={save}>{t('common.save')}</button>
      </div>
      <section className="mx-panel">
        <h3 className="mx-panel-title">{t('mySet.tierTitle')}</h3>
        {info && (
          <>
            <p className="mx-muted">{t('tier.cap', { tier: t(`tier.${info.cap}`) })}</p>
            {isHuman ? (
              <div role="radiogroup" aria-label={t('mySet.myTier')}>
                {upTo(info.cap).map((x) => (
                  <div key={x} className="mx-tier-opt">
                    <label className="mx-radio"><input type="radio" name="own-tier" aria-label={t(`tier.${x}`)} checked={own === x} onChange={() => setOwn(x)} /><b>{t(`tier.${x}`)}</b></label>
                    <span className="mx-muted"> {t(`tier.${x}.desc`)}</span>
                  </div>
                ))}
              </div>
            ) : <p>{t('mySet.myTier')}：<b>{t(`tier.${info.effective}`)}</b></p>}
          </>
        )}
      </section>
      {agentList.length > 0 && (
        <section className="mx-panel">
          <h3 className="mx-panel-title">{t('mySet.agents')}</h3>
          {agentList.map((a) => {
            const ai = a.searchTier;
            if (!ai) return null;
            return (
              <div key={a.id} className="mx-tier-agent">
                <b>{a.name}</b> <span className="mx-muted">{t('tier.cap', { tier: t(`tier.${ai.cap}`) })}</span>
                <select className="mx-select" aria-label={a.name} value={agents[a.id] ?? ''} onChange={(e) => setAgents({ ...agents, [a.id]: e.target.value as SearchTier | '' })}>
                  {/* 跟随时 Agent 的档位 = 负责人（我）当前选择的档位，再按 Agent 的上限截断 */}
                  <option value="">{t('tier.followOwnerNow', { tier: t(`tier.${minTier(isHuman ? own : info?.tier ?? 'off', ai.cap)}`) })}</option>
                  {upTo(ai.cap).map((x) => <option key={x} value={x}>{t(`tier.${x}`)}</option>)}
                </select>
              </div>
            );
          })}
        </section>
      )}
      <p className="mx-hint">ℹ️ {t('tier.newSession')}</p>
    </>
  );
}
