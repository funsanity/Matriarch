import { useT } from '../i18n';

export type StatKey = 'avoided' | 'missed' | 'added' | 'netReduced';

/** 价值看板四个关键数字：避坑、漏召回、新增、净减少。 */
export function StatTiles({ avoided, missed, added, netReduced, selected, onSelect }: {
  avoided: number;
  missed: number;
  added: number;
  netReduced: number;
  selected?: StatKey;
  onSelect?(k: StatKey): void;
}) {
  const t = useT();
  const tiles: { key: StatKey; value: number; hint: string; tone: string }[] = [
    { key: 'avoided', value: avoided, hint: t('stats.avoidedHint', { n: avoided }), tone: 'primary' },
    { key: 'missed', value: missed, hint: t('stats.missedHint'), tone: missed > 0 ? 'warning' : 'neutral' },
    { key: 'added', value: added, hint: t('stats.addedHint'), tone: 'neutral' },
    { key: 'netReduced', value: netReduced, hint: t('stats.netReducedHint'), tone: netReduced > 0 ? 'success' : 'neutral' },
  ];
  return (
    <div className="mx-stats">
      {tiles.map((s) => {
        const Tag = onSelect ? 'button' : 'div';
        return (
          <Tag key={s.key} type={onSelect ? 'button' : undefined} className={`mx-stat mx-tone-${s.tone}${selected === s.key ? ' is-on' : ''}`} onClick={onSelect ? () => onSelect(s.key) : undefined}>
            <span className="mx-stat-label">{t(`stats.${s.key}`)}</span>
            <span className="mx-stat-value">{s.value}</span>
            <span className="mx-stat-hint">{s.hint}</span>
          </Tag>
        );
      })}
    </div>
  );
}
