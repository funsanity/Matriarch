import { useCallback, useEffect, useState } from 'react';
import type { Memory } from '@matriarch/shared/types';
import { Badge, EmptyState, FavoriteControl, MemoryCard, MemoryDetail, useT, type DetailTab, type MemoryExtras, type MemoryLike } from '@matriarch/shared/ui';
import { errorText, qs } from '../api';
import { useLocal } from '../app';

interface DetailData { memory: Memory; thread?: MemoryExtras['thread']; likes?: MemoryExtras['likes']; feedback?: MemoryExtras['feedback']; favorite?: boolean }
interface EvidenceCheck { status: 'ok' | 'pending-merge' | 'invalid'; missing: { path: string }[] }
/** 颜色按默认阈值（低于 30 建议删除、低于 60 建议复审）；客户端不读服务端设置。 */
const healthTone = (n: number) => (n < 30 ? 'danger' : n < 60 ? 'warning' : 'success');

/** 客户端记忆详情：点赞仅人类、收藏、本机证据核对。 */
export function LocalDetail({ id, onChanged }: { id: string; onChanged?(): void }) {
  const s = useLocal();
  const t = useT();
  const [data, setData] = useState<DetailData | null>(null);
  const [extras, setExtras] = useState<Partial<MemoryExtras>>({});
  const [evidence, setEvidence] = useState<EvidenceCheck | null>(null);
  const [push, setPush] = useState<{ pushUntil: string | null; pushing: boolean } | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await s.client.server.get<DetailData>(`/memories/${id}`);
      setData(d);
      setPush(null);
      if (d.favorite) {
        // 详情不带推送状态：从收藏列表取（旧服务端没有这两个字段则不显示状态）
        s.client.server.get<{ entries: { id: string; pushUntil?: string | null; pushing?: boolean }[] }>(`/favorites${qs({ project: d.memory.projectId, limit: 100 })}`)
          .then((r) => {
            const e = r.entries.find((x) => x.id === id);
            if (e && e.pushing !== undefined) setPush({ pushUntil: e.pushUntil ?? null, pushing: e.pushing });
          })
          .catch(() => {});
      }
      setExtras({});
      s.client.local.get<EvidenceCheck>(`/evidence/${id}`).then(setEvidence).catch(() => setEvidence(null));
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  }, [id]);
  useEffect(() => { setData(null); load(); }, [load]);

  const onTab = async (tab: DetailTab) => {
    if (tab === 'versions' && !extras.versions) {
      const r = await s.client.server.get(`/memories/${id}/versions`).catch(() => ({ versions: [] }));
      setExtras((x) => ({ ...x, versions: r.versions }));
    }
    if (tab === 'reads' && !extras.reads) {
      const r = await s.client.server.get(`/memories/${id}/reads`).catch(() => ({ reads: [], avoided: 0 }));
      setExtras((x) => ({ ...x, reads: r.reads.map((e: any) => ({ memberName: e.memberName, at: e.at, reason: e.reason, kind: e.kind })), avoided: r.avoided }));
    }
  };

  if (!data) return <div className="mx-panel"><p className="mx-muted">{t('common.loading')}</p></div>;
  const m = data.memory;
  const meId = s.me?.id;
  const liked = !!data.likes?.likers.some((l) => l.id === meId);
  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await load();
      onChanged?.();
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  const actions = (
    <>
      {s.isHuman && s.can('memory.like') && (
        <button type="button" className="mx-btn" onClick={() => act(() => (liked ? s.client.server.del(`/memories/${m.id}/like`) : s.client.server.post(`/memories/${m.id}/like`)))}>
          ▲ {liked ? t('mem.unlike') : t('mem.like')} · {data.likes?.total ?? 0}
        </button>
      )}
      {!s.offline && (
        <FavoriteControl
          favorite={!!data.favorite}
          pushUntil={push?.pushUntil}
          pushing={push?.pushing}
          onSet={(days) => act(() => s.client.server.post(`/memories/${m.id}/favorite`, { days }))}
          onRemove={() => act(() => s.client.server.del(`/memories/${m.id}/favorite`))}
        />
      )}
      <span className="mx-spacer" />
      {typeof m.health === 'number' && (
        <>
          <Badge tone={healthTone(m.health)}>{t('mem.health', { n: Math.round(m.health) })}</Badge>
          {m.healthParts && (
            <span className="mx-muted">
              {t('mem.healthParts', { review: Math.round(m.healthParts.review), usage: Math.round(m.healthParts.usage), evidence: Math.round(m.healthParts.evidence), freshness: Math.round(m.healthParts.freshness) })}
            </span>
          )}
        </>
      )}
      {evidence && evidence.status !== 'ok' && (
        <Badge tone={evidence.status === 'invalid' ? 'danger' : 'warning'}>{t(`local.evidence.${evidence.status}`, { files: evidence.missing.map((e) => e.path).join(', ') })}</Badge>
      )}
    </>
  );
  return (
    <MemoryDetail
      key={m.id + m.version}
      memory={m}
      actions={actions}
      onTabChange={onTab}
      extras={{
        ...extras,
        typeName: s.types.find((x) => x.id === m.typeId)?.name,
        languageNames: m.languageIds.map((l) => s.languages.find((x) => x.id === l)?.name ?? l),
        thread: data.thread,
        likes: data.likes,
        feedback: data.feedback,
        favorite: data.favorite,
      }}
    />
  );
}

export interface ListItem { id: string; title: string; summary: string; typeId: string; status?: Memory['status']; tags?: string[]; updatedAt?: string; likes?: number; avoided?: number; reason?: string; favorite?: boolean; pushUntil?: string | null; pushing?: boolean }
const asCard = (m: ListItem): MemoryLike => ({ id: m.id, title: m.title, summary: m.summary, status: m.status ?? 'active', tags: m.tags ?? [], updatedAt: m.updatedAt ?? '' });

/** 左列表右详情的通用布局。 */
export function MemoryBrowser({ items, selected, onSelect, empty, onChanged }: { items: ListItem[] | null; selected: string | null; onSelect(id: string): void; empty?: string; onChanged?(): void }) {
  const s = useLocal();
  const t = useT();
  return (
    <div className="mx-grid-2">
      <div className="mx-list-col">
        {items === null ? <p className="mx-muted">{t('common.loading')}</p> : items.length === 0 ? <EmptyState title={empty} /> : items.map((m) => (
          <MemoryCard key={m.id} memory={asCard(m)} typeName={s.types.find((x) => x.id === m.typeId)?.name} likes={m.likes} avoided={m.avoided} favorite={m.favorite} push={m.favorite && typeof m.pushing === 'boolean' ? { pushUntil: m.pushUntil, pushing: m.pushing } : undefined} reason={m.reason} selected={m.id === selected} onClick={() => onSelect(m.id)} />
        ))}
      </div>
      <div className="mx-detail-col">
        {selected ? <LocalDetail id={selected} onChanged={onChanged} /> : <div className="mx-panel"><EmptyState title={t('mem.select')} /></div>}
      </div>
    </div>
  );
}
