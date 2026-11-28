import type { Memory } from '../../src/types';
import { useT } from '../i18n';
import { Badge, STATUS_TONE } from './Badge';

export type MemoryLike = Pick<Memory, 'id' | 'title' | 'summary' | 'status' | 'tags' | 'updatedAt'> & Partial<Pick<Memory, 'triggers'>>;

/** 列表中的一条记忆；reason 用于"为什么给我这条"。 */
export function MemoryCard({ memory, typeName, likes, avoided, favorite, reason, selected, onClick }: {
  memory: MemoryLike;
  typeName?: string;
  likes?: number;
  avoided?: number;
  favorite?: boolean;
  reason?: string;
  selected?: boolean;
  onClick?(): void;
}) {
  const t = useT();
  const Tag = onClick ? 'button' : 'article';
  return (
    <Tag type={onClick ? 'button' : undefined} className={`mx-card${selected ? ' is-selected' : ''}`} onClick={onClick} aria-current={selected || undefined}>
      <div className="mx-card-head">
        <h4 className="mx-card-title">{memory.title}</h4>
        {favorite && <span className="mx-star" title={t('detail.favorited')} aria-label={t('detail.favorited')}>★</span>}
      </div>
      <p className="mx-card-summary">{memory.summary}</p>
      {reason && <p className="mx-card-reason"><span>{t('common.why')}</span>{reason}</p>}
      <div className="mx-meta">
        <Badge tone={STATUS_TONE[memory.status]}>{t(`status.${memory.status}`)}</Badge>
        {typeName && <Badge tone="primary">{typeName}</Badge>}
        {memory.tags.slice(0, 3).map((x) => <Badge key={x}>{x}</Badge>)}
        <span className="mx-meta-spacer" />
        {avoided !== undefined && avoided > 0 && <span className="mx-meta-num" title={t('detail.avoided')}>🛡 {avoided}</span>}
        {likes !== undefined && <span className="mx-meta-num" title={t('detail.likes')}>▲ {likes}</span>}
      </div>
    </Tag>
  );
}
