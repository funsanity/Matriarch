import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Memory, MemoryBody, MemoryStatus, SourceKind } from '@matriarch/shared/types';
import { Badge, Chips, ConfirmButton, EmptyState, FavoriteControl, healthTone, MemoryCard, MemoryDetail, useT, type DetailTab, type MemoryExtras } from '@matriarch/shared/ui';
import { HttpError, qs } from '../api';
import { errorText, useSession } from '../app';
import { useRoute } from '../router';
import { fmtTime, ProposalCard, type ProposalView } from '../proposals';
import { VersionsPanel } from '../versions';

const STATUSES: MemoryStatus[] = ['active', 'pending', 'expired', 'merged'];
const SOURCES: SourceKind[] = ['agent', 'web', 'cli', 'ci', 'import'];
const BODY_KEYS: (keyof MemoryBody)[] = ['problem', 'cause', 'attempts', 'solution', 'verification', 'limits'];
const UNDOABLE = new Set(['approve', 'auto-activate', 'delete', 'reject']);

interface CuratorVerdict { health?: number; purpose?: string; stillValid?: boolean; notes?: string; kinds?: string[]; at?: string }
interface DetailData { memory: Memory; thread: MemoryExtras['thread']; threadLikes?: number; likes: MemoryExtras['likes']; feedback: MemoryExtras['feedback']; favorite: boolean; curatorVerdict?: CuratorVerdict | null }

/** 复审记录：整理 AI 的最近评价、健康分构成、涉及这条记忆的建议历史。 */
function ReviewLog({ memory: m, verdict, proposals }: { memory: Memory; verdict: CuratorVerdict | null | undefined; proposals: ProposalView[] | null }) {
  const t = useT();
  return (
    <>
      <section className="mx-section">
        <h5>{t('review.verdict')}</h5>
        {typeof m.health === 'number' && (
          <div className="mx-feedback">
            <Badge tone={healthTone(m.health)}>{t('review.health')} {m.health}</Badge>
            {m.healthParts && (['review', 'usage', 'evidence', 'freshness'] as const).map((k) => (
              <span key={k} className="mx-fb mx-tone-neutral">{t(`review.part.${k}`)} <b>{m.healthParts![k]}</b></span>
            ))}
          </div>
        )}
        {verdict ? (
          <dl className="mx-kv">
            {verdict.purpose && <><dt>{t('review.purpose')}</dt><dd>{verdict.purpose}</dd></>}
            {verdict.stillValid !== undefined && <><dt>{t('review.stillValid')}</dt><dd>{verdict.stillValid ? t('common.yes') : t('common.no')}</dd></>}
            {verdict.notes && <><dt>{t('review.notes')}</dt><dd>{verdict.notes}</dd></>}
            {(verdict.at ?? m.reviewedAt) && <><dt>{t('review.reviewedAt')}</dt><dd>{fmtTime((verdict.at ?? m.reviewedAt)!)}</dd></>}
          </dl>
        ) : <p className="mx-muted">{t('review.noVerdict')}</p>}
      </section>
      <section className="mx-section">
        <h5>{t('review.history')}</h5>
        {proposals === null ? <p className="mx-muted">{t('common.loading')}</p>
          : proposals.length === 0 ? <p className="mx-muted">{t('review.noHistory')}</p>
          : proposals.map((p) => <ProposalCard key={p.id} p={p} />)}
      </section>
    </>
  );
}

function EditForm({ memory, onSaved, onCancel }: { memory: Memory; onSaved(m: Memory): void; onCancel(): void }) {
  const s = useSession();
  const t = useT();
  const [title, setTitle] = useState(memory.title);
  const [summary, setSummary] = useState(memory.summary);
  const [body, setBody] = useState<MemoryBody>({ ...memory.body });
  const [error, setError] = useState('');
  const save = async () => {
    if (!body.verification.trim()) return setError(t('mem.verificationRequired'));
    try {
      const r = await s.api.patch<{ memory: Memory }>(`/memories/${memory.id}`, { baseVersion: memory.version, patch: { title, summary, body } });
      onSaved(r.memory);
    } catch (err) {
      setError(err instanceof HttpError && err.status === 409 ? t('mem.conflict') : errorText(err));
    }
  };
  return (
    <div className="mx-panel mx-edit">
      <div className="mx-field"><label>{t('mem.fieldTitle')}</label><input className="mx-input" value={title} onChange={(e) => setTitle(e.target.value)} /></div>
      <div className="mx-field"><label>{t('mem.fieldSummary')}</label><textarea className="mx-textarea" rows={2} value={summary} onChange={(e) => setSummary(e.target.value)} /></div>
      {BODY_KEYS.map((k) => (
        <div key={k} className={`mx-field${k === 'verification' ? ' is-required' : ''}`}>
          <label>{t(`body.${k}`)}</label>
          <textarea className="mx-textarea" value={body[k]} onChange={(e) => setBody({ ...body, [k]: e.target.value })} />
        </div>
      ))}
      {error && <p className="mx-field-error" role="alert">{error}</p>}
      <div className="mx-detail-actions">
        <button type="button" className="mx-btn mx-btn-primary" onClick={save}>{t('mem.save')}</button>
        <button type="button" className="mx-btn" onClick={onCancel}>{t('common.cancel')}</button>
      </div>
    </div>
  );
}

function Detail({ id, onChanged }: { id: string; onChanged(): void }) {
  const s = useSession();
  const t = useT();
  const [data, setData] = useState<DetailData | null>(null);
  const [extras, setExtras] = useState<Partial<MemoryExtras>>({});
  const [undoEntry, setUndoEntry] = useState<{ id: string; action: string } | null>(null);
  const [editing, setEditing] = useState(false);
  const [history, setHistory] = useState<ProposalView[] | null>(null);
  const [push, setPush] = useState<{ pushUntil: string | null; pushing: boolean } | null>(null);
  const { navigate } = useRoute();

  const load = useCallback(async () => {
    try {
      const d = await s.api.get<DetailData>(`/memories/${id}`);
      setData(d);
      setExtras({});
      setHistory(null);
      setPush(null);
      if (d.favorite) {
        // 详情不带推送状态：从收藏列表取（旧服务端没有这两个字段则不显示状态）
        s.api.get<{ entries: { id: string; pushUntil?: string | null; pushing?: boolean }[] }>(`/favorites${qs({ project: d.memory.projectId, limit: 100 })}`)
          .then((r) => {
            const e = r.entries.find((x) => x.id === id);
            if (e && e.pushing !== undefined) setPush({ pushUntil: e.pushUntil ?? null, pushing: e.pushing });
          })
          .catch(() => {});
      }
      if (s.can('admin.settings')) {
        const a = await s.api.get<{ entries: { id: string; action: string; undoneAt: string | null }[] }>(`/audit${qs({ target: id, limit: 10 })}`).catch(() => ({ entries: [] }));
        const e = a.entries.find((x) => UNDOABLE.has(x.action) && !x.undoneAt);
        setUndoEntry(e ? { id: e.id, action: e.action } : null);
      }
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  }, [id]);

  useEffect(() => {
    setData(null);
    setEditing(false);
    load();
  }, [load]);

  const onTab = async (tab: DetailTab) => {
    if (tab === 'review' && history === null && data) {
      const r = await s.api.get<{ proposals: ProposalView[] }>(`/proposals${qs({ project: data.memory.projectId, memory: id })}`).catch(() => ({ proposals: [] }));
      setHistory(r.proposals);
    }
    if (tab === 'versions' && !extras.versions) {
      const r = await s.api.get(`/memories/${id}/versions`).catch(() => ({ versions: [] }));
      setExtras((x) => ({ ...x, versions: r.versions }));
    }
    if (tab === 'reads' && !extras.reads) {
      const r = await s.api.get(`/memories/${id}/reads`).catch(() => ({ reads: [], avoided: 0 }));
      setExtras((x) => ({ ...x, reads: r.reads.map((e: any) => ({ memberName: e.memberName, at: e.at, reason: e.reason, kind: e.kind })), avoided: r.avoided }));
    }
  };

  if (!data) return <div className="mx-panel"><p className="mx-muted">{t('common.loading')}</p></div>;
  const m = data.memory;
  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      s.notify(t('mem.done'));
      await load();
      onChanged();
    } catch (err) {
      s.notify(errorText(err), 'danger');
    }
  };
  if (editing) return <EditForm memory={m} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); load(); onChanged(); }} />;

  const typeName = s.types.find((x) => x.id === m.typeId)?.name;
  const actions = (
    <>
      {m.status === 'pending' && s.can('memory.approve', m.projectId) && (
        <>
          <button type="button" className="mx-btn mx-btn-primary" onClick={() => act(() => s.api.post(`/memories/${m.id}/approve`))}>{t('mem.approve')}</button>
          <button type="button" className="mx-btn" onClick={() => act(() => s.api.post(`/memories/${m.id}/reject`))}>{t('mem.reject')}</button>
        </>
      )}
      {m.status !== 'recycled' && s.can('memory.edit', m.projectId) && <button type="button" className="mx-btn" onClick={() => setEditing(true)}>{t('mem.edit')}</button>}
      {s.can('memory.like', m.projectId) && (
        <button type="button" className="mx-btn" onClick={() => act(() => (data.likes?.likers.some((l) => l.id === s.me.id) ? s.api.del(`/memories/${m.id}/like`) : s.api.post(`/memories/${m.id}/like`)))}>
          ▲ {data.likes?.likers.some((l) => l.id === s.me.id) ? t('mem.unlike') : t('mem.like')} · {data.likes?.total ?? 0}
        </button>
      )}
      {s.can('memory.favorite', m.projectId) && (
        <FavoriteControl
          favorite={!!data.favorite}
          pushUntil={push?.pushUntil}
          pushing={push?.pushing}
          onSet={(days) => act(() => s.api.post(`/memories/${m.id}/favorite`, { days }))}
          onRemove={() => act(() => s.api.del(`/memories/${m.id}/favorite`))}
        />
      )}
      {m.status === 'active' && s.can('event.resolve', m.projectId) && <button type="button" className="mx-btn" onClick={() => navigate(`/reviews${qs({ ids: m.id })}`)}>{t('mem.reviewNow')}</button>}
      {undoEntry && <button type="button" className="mx-btn" onClick={() => act(() => s.api.post(`/memories/${m.id}/undo/${undoEntry.id}`))}>{t('mem.undo')}（{undoEntry.action}）</button>}
      <span className="mx-spacer" />
      {m.status === 'recycled'
        ? s.can('memory.delete', m.projectId) && <button type="button" className="mx-btn" onClick={() => act(() => s.api.post(`/memories/${m.id}/restore`))}>{t('mem.restore')}</button>
        : s.can('memory.delete', m.projectId) && <ConfirmButton onConfirm={() => act(() => s.api.post(`/memories/${m.id}/delete`))}>{t('mem.delete')}</ConfirmButton>}
    </>
  );
  return (
    <MemoryDetail
      key={m.id + m.version}
      memory={m}
      actions={actions}
      onTabChange={onTab}
      panels={{
        versions: <VersionsPanel memory={m} versions={extras.versions} onRolledBack={() => { load(); onChanged(); }} />,
        ...(s.can('event.resolve', m.projectId) ? { review: <ReviewLog memory={m} verdict={data.curatorVerdict} proposals={history} /> } : {}),
      }}
      extras={{
        ...extras,
        typeName,
        languageNames: m.languageIds.map((l) => s.languages.find((x) => x.id === l)?.name ?? l),
        thread: data.thread,
        threadLikes: data.threadLikes,
        likes: data.likes,
        feedback: data.feedback,
        favorite: data.favorite,
      }}
    />
  );
}

/** 记忆页：类型卡片 + 语言/状态/来源筛选，左列表右详情。 */
export function Memories() {
  const s = useSession();
  const t = useT();
  const { query, navigate } = useRoute();
  const selected = query.get('id');
  const q = query.get('q') ?? '';
  const [typeId, setTypeId] = useState('');
  const [status, setStatus] = useState<MemoryStatus>('active');
  const [languageId, setLanguageId] = useState('');
  const [source, setSource] = useState('');
  const [sort, setSort] = useState<'updated' | 'health'>('updated');
  const [list, setList] = useState<Memory[] | null>(null);
  const [all, setAll] = useState<Memory[]>([]);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    setList(null);
    const base = { project: s.projectId, includePublic: '1', limit: 200 };
    const listReq = q
      ? s.api.get<{ hits: { entry: { id: string } }[] }>(`/search${qs({ project: s.projectId, q, limit: 50 })}`).then(async (r) => {
          const ids = new Set(r.hits.map((h) => h.entry.id));
          const page = await s.api.get<{ memories: Memory[] }>(`/memories${qs({ ...base, status })}`);
          return page.memories.filter((m) => ids.has(m.id));
        })
      : s.api.get<{ memories: Memory[] }>(`/memories${qs({ ...base, status, type: typeId, language: languageId, sort: sort === 'health' ? 'health' : '' })}`).then((r) => r.memories);
    listReq.then(setList).catch((e) => { s.notify(errorText(e), 'danger'); setList([]); });
    s.api.get<{ memories: Memory[] }>(`/memories${qs({ ...base, status })}`).then((r) => setAll(r.memories)).catch(() => setAll([]));
  }, [s.projectId, status, typeId, languageId, q, sort, reload]);

  const shown = useMemo(() => (list ?? []).filter((m) => !source || m.source.kind === source), [list, source]);
  const typeCounts = useMemo(() => {
    const c = new Map<string, number>();
    for (const m of all) c.set(m.typeId, (c.get(m.typeId) ?? 0) + 1);
    return c;
  }, [all]);
  const open = (id: string) => navigate(`/memories${qs({ q, id })}`);

  return (
    <>
      <div className="mx-page-head">
        <h1 className="mx-page-title">{t('mem.title')}</h1>
        {q && <span className="mx-badge mx-tone-primary">“{q}”<button type="button" className="mx-x" aria-label={t('common.close')} onClick={() => navigate('/memories')}>×</button></span>}
        <span className="mx-spacer" />
        <span className="mx-muted">{t('mem.count', { n: shown.length })}</span>
      </div>
      <div className="mx-type-cards" role="group" aria-label={t('nav.types')}>
        <button type="button" className={`mx-type-card${typeId === '' ? ' is-on' : ''}`} onClick={() => setTypeId('')}>
          <b>{t('mem.allTypes')}</b><span>{all.length}</span>
        </button>
        {s.types.filter((x) => !x.personal).map((x) => (
          <button key={x.id} type="button" className={`mx-type-card${typeId === x.id ? ' is-on' : ''}`} onClick={() => setTypeId(x.id)}>
            <b>{x.name}</b><span>{typeCounts.get(x.id) ?? 0}</span>
            <small>{x.threshold} · {x.approval}</small>
          </button>
        ))}
      </div>
      <div className="mx-panel mx-filters">
        <Chips label={t('mem.status')} value={status} onChange={(v) => setStatus(v as MemoryStatus)} options={STATUSES.map((x) => ({ value: x, label: t(`status.${x}`) }))} />
        <Chips label={t('mem.language')} value={languageId} onChange={(v) => setLanguageId(v as string)} options={[{ value: '', label: t('common.all') }, ...s.languages.map((l) => ({ value: l.id, label: l.name }))]} />
        <Chips label={t('mem.sort')} value={sort} onChange={(v) => setSort(v as 'updated' | 'health')} options={[{ value: 'updated', label: t('mem.sort.updated') }, { value: 'health', label: t('mem.sort.health') }]} />
        <Chips label={t('mem.source')} value={source} onChange={(v) => setSource(v as string)} options={[{ value: '', label: t('common.all') }, ...SOURCES.map((x) => ({ value: x, label: t(`source.${x}`) }))]} />
      </div>
      <div className="mx-grid-2">
        <div className="mx-list-col">
          {list === null ? <p className="mx-muted">{t('common.loading')}</p> : shown.length === 0 ? <EmptyState /> : shown.map((m) => (
            <MemoryCard key={m.id} memory={m} typeName={s.types.find((x) => x.id === m.typeId)?.name} selected={m.id === selected} onClick={() => open(m.id)} />
          ))}
        </div>
        <div className="mx-detail-col">
          {selected ? <Detail id={selected} onChanged={() => setReload((n) => n + 1)} /> : <div className="mx-panel"><EmptyState title={t('mem.select')} /></div>}
        </div>
      </div>
    </>
  );
}
