import { useEffect, useState } from 'react';
import { isVerificationMissing } from '@matriarch/shared/verification';
import type { AppliesTo, Evidence, Id, MemoryBody, Triggers } from '@matriarch/shared/types';
import { Badge, Chips, EmptyState, useRoute, useT } from '@matriarch/shared/ui';
import { errorText, qs } from '../api';
import { useLocal } from '../app';

type SourceKind = 'uncommitted' | 'commit' | 'range';
interface DiffInfo { files: string[]; added: number; removed: number; commits: { sha: string; message: string }[] }
interface SessionRef { tool: 'claude' | 'codex'; id: string; title: string; at: string; turns: number }
interface Candidate { typeId: Id; languageIds: Id[]; tags: string[]; title: string; summary: string; body: MemoryBody; triggers: Triggers; appliesTo: AppliesTo[]; evidence: Evidence[] }
interface Draft { id: Id; worth: boolean; reasonIfNot?: string; candidate?: Candidate; similar: { id: Id; title: string; suggestThread: boolean }[]; truncated?: boolean }
type Result = { kind: 'pending' | 'active'; memoryId: Id } | { kind: 'returned'; score: number; comments: string } | { kind: 'queued' } | { kind: 'personal' } | { kind: 'discarded' };

const BODY_KEYS: (keyof MemoryBody)[] = ['problem', 'cause', 'attempts', 'solution', 'verification', 'limits'];
/** 服务端草稿候选还带 projectId/authorId 等字段；共享与存个人时只回传可编辑部分。 */
const editable = (c: Candidate): Candidate => ({
  typeId: c.typeId, languageIds: c.languageIds, tags: c.tags, title: c.title, summary: c.summary,
  body: c.body, triggers: c.triggers, appliesTo: c.appliesTo, evidence: c.evidence,
});
const lines = (xs: string[]) => xs.join('\n');
const unlines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);
const when = (iso: string) => iso.replace('T', ' ').slice(5, 16);

function Steps({ at }: { at: number }) {
  const t = useT();
  const labels = [t('cap.stepSource'), t('cap.stepGenerate'), t('cap.stepPreview'), t('cap.stepReview'), t('cap.stepActive')];
  return (
    <ol className="mx-steps">
      {labels.map((l, i) => <li key={l} className={i < at ? 'is-done' : i === at ? 'is-on' : ''}><span>{i < at ? '✓' : i + 1}</span>{l}</li>)}
    </ol>
  );
}

/** 创建记忆：来源 + 会话 → 生成 → 预览修改 → 共享 / 只存为个人记忆 / 丢弃。 */
export function Capture() {
  const s = useLocal();
  const t = useT();
  const { query } = useRoute();
  const [kind, setKind] = useState<SourceKind>('uncommitted');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('HEAD');
  const [info, setInfo] = useState<{ uncommitted?: DiffInfo; commit?: DiffInfo }>({});
  const [sessions, setSessions] = useState<SessionRef[]>([]);
  const [sessionId, setSessionId] = useState<string>(query.get('session') ?? '');
  const [quota, setQuota] = useState<{ used: number; limit: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [edit, setEdit] = useState<Candidate | null>(null);
  const [appendTo, setAppendTo] = useState<{ id: Id; title: string } | null>(null);
  const [result, setResult] = useState<Result | null>(null);

  useEffect(() => {
    s.client.local.get<DiffInfo>('/diff?kind=uncommitted').then((d) => setInfo((x) => ({ ...x, uncommitted: d }))).catch(() => {});
    s.client.local.get<DiffInfo>('/diff?kind=commit').then((d) => setInfo((x) => ({ ...x, commit: d }))).catch(() => {});
    s.client.local.get<{ sessions: SessionRef[] }>('/sessions').then((r) => {
      setSessions(r.sessions);
      setSessionId((id) => (r.sessions.some((x) => x.id === id) ? id : ''));
    }).catch(() => {});
    if (s.projectId) s.client.server.get(`/capture/quota${qs({ project: s.projectId })}`).then(setQuota).catch(() => {});
  }, []);

  const create = async () => {
    setBusy(true);
    try {
      const scope = kind === 'range' ? { kind, from, to } : { kind };
      const r = await s.client.local.post<{ draft: Draft }>('/drafts', { scope, sessionId: sessionId || undefined });
      setDraft(r.draft);
      setEdit(r.draft.candidate ? editable(structuredClone(r.draft.candidate)) : null);
      setAppendTo(null);
      setQuota((q) => (q ? { ...q, used: q.used + 1 } : q));
    } catch (err) {
      s.notify(errorText(err), 'danger');
    } finally {
      setBusy(false);
    }
  };

  const finish = async (action: 'share' | 'personal' | 'discard') => {
    if (!draft || !edit) return;
    setBusy(true);
    try {
      if (action === 'share') {
        const r = await s.client.server.post<Result>(`/drafts/${draft.id}/share`, { edits: edit, ...(appendTo ? { appendTo: appendTo.id } : {}) });
        setResult(r);
      } else if (action === 'personal') {
        await s.client.local.post(`/drafts/${draft.id}/personal`, { edits: edit });
        setResult({ kind: 'personal' });
      } else {
        await s.client.server.post(`/drafts/${draft.id}/discard`).catch(() => undefined);
        setResult({ kind: 'discarded' });
      }
    } catch (err) {
      s.notify(errorText(err), 'danger');
    } finally {
      setBusy(false);
    }
  };

  const reset = () => { setDraft(null); setEdit(null); setResult(null); setAppendTo(null); };
  const left = quota ? Math.max(0, quota.limit - quota.used) : null;

  if (result) {
    const text = result.kind === 'returned' ? t('cap.result.returned', { score: result.score, comments: result.comments }) : t(`cap.result.${result.kind}`);
    const tone = result.kind === 'returned' ? 'warning' : result.kind === 'discarded' ? 'neutral' : 'success';
    return (
      <>
        <div className="mx-page-head"><h1 className="mx-page-title">{t('cap.title')}</h1></div>
        <Steps at={result.kind === 'active' ? 5 : result.kind === 'pending' || result.kind === 'queued' ? 4 : 3} />
        <section className={`mx-panel mx-result mx-tone-${tone}`} role="status">
          <p>{text}</p>
          {result.kind === 'returned' && edit && <button type="button" className="mx-btn" onClick={() => finish('personal')}>{t('cap.personal')}</button>}
          <button type="button" className="mx-btn mx-btn-primary" onClick={reset}>{t('cap.again')}</button>
        </section>
      </>
    );
  }

  if (draft && edit) {
    const missing = isVerificationMissing(edit.body.verification);
    const set = (p: Partial<Candidate>) => setEdit({ ...edit, ...p });
    const suggestion = draft.similar.find((x) => x.suggestThread) ?? draft.similar[0];
    return (
      <>
        <div className="mx-page-head"><h1 className="mx-page-title">{t('cap.title')}</h1>{draft.truncated && <Badge tone="warning">truncated</Badge>}</div>
        <Steps at={2} />
        {suggestion && (
          <div className="mx-similar" role="note">
            <b>{t('cap.similar')}</b>《{suggestion.title}》{t('cap.similarHint')}
            {appendTo ? (
              <><Badge tone="primary">{t('cap.appending', { title: appendTo.title })}</Badge><button type="button" className="mx-btn mx-btn-sm" onClick={() => setAppendTo(null)}>{t('cap.newInstead')}</button></>
            ) : <button type="button" className="mx-btn mx-btn-sm mx-btn-primary" onClick={() => setAppendTo({ id: suggestion.id, title: suggestion.title })}>{t('cap.appendTo')}</button>}
          </div>
        )}
        <section className="mx-panel mx-capture-form">
          <div className="mx-field"><label htmlFor="cap-title">{t('mem.fieldTitle')}</label><input id="cap-title" className="mx-input mx-input-lg" value={edit.title} onChange={(e) => set({ title: e.target.value })} /></div>
          <div className="mx-field"><label htmlFor="cap-summary">{t('mem.fieldSummary')} <span className="mx-muted">{t('cap.summaryHint')}</span></label><textarea id="cap-summary" className="mx-textarea" rows={2} maxLength={500} value={edit.summary} onChange={(e) => set({ summary: e.target.value })} /></div>
          <div className="mx-form-grid">
            <div className="mx-field"><label>{t('cap.type')}</label><Chips value={edit.typeId} onChange={(v) => set({ typeId: v as string })} options={s.types.filter((x) => !x.personal).map((x) => ({ value: x.id, label: x.name }))} /></div>
            <div className="mx-field"><label>{t('cap.languages')}</label><Chips multi value={edit.languageIds} onChange={(v) => set({ languageIds: v as string[] })} options={s.languages.map((l) => ({ value: l.id, label: l.name }))} /></div>
          </div>
          <h3 className="mx-panel-title">{t('cap.body')}</h3>
          {BODY_KEYS.map((k) => (
            <div key={k} className={`mx-field${k === 'verification' ? ' is-required' : ''}`}>
              <label htmlFor={`cap-${k}`}>{t(`body.${k}`)}</label>
              <textarea id={`cap-${k}`} className={`mx-textarea${k === 'verification' && missing ? ' is-invalid' : ''}`} rows={k === 'attempts' ? 4 : 2} value={edit.body[k]} onChange={(e) => set({ body: { ...edit.body, [k]: e.target.value } })} />
            </div>
          ))}
          <div className="mx-form-grid">
            <div className="mx-field"><label htmlFor="cap-files">{t('cap.triggerFiles')}</label><textarea id="cap-files" className="mx-textarea mx-mono" rows={2} placeholder={t('cap.listHint')} value={lines(edit.triggers.files)} onChange={(e) => set({ triggers: { ...edit.triggers, files: unlines(e.target.value) } })} /></div>
            <div className="mx-field"><label htmlFor="cap-errors">{t('cap.triggerErrors')}</label><textarea id="cap-errors" className="mx-textarea mx-mono" rows={2} placeholder={t('cap.listHint')} value={lines(edit.triggers.errorSignatures)} onChange={(e) => set({ triggers: { ...edit.triggers, errorSignatures: unlines(e.target.value) } })} /></div>
            <div className="mx-field"><label htmlFor="cap-kw">{t('cap.triggerKeywords')}</label><textarea id="cap-kw" className="mx-textarea" rows={2} placeholder={t('cap.listHint')} value={lines(edit.triggers.keywords)} onChange={(e) => set({ triggers: { ...edit.triggers, keywords: unlines(e.target.value) } })} /></div>
          </div>
          {edit.evidence.length > 0 && <p className="mx-muted">{t('cap.evidence')}：{edit.evidence.map((e) => <code key={e.path}>{e.path}{e.commit ? ` @${e.commit.slice(0, 7)}` : ''}</code>)}</p>}
        </section>
        <div className="mx-capture-bar">
          {missing ? <span className="mx-field-error" role="alert">⚠️ {t('cap.verifyMissing')}</span> : <span className="mx-muted">{t('cap.reviewHint')}</span>}
          <span className="mx-spacer" />
          <button type="button" className="mx-btn mx-btn-primary" disabled={busy || missing || !edit.title.trim() || !edit.summary.trim()} onClick={() => finish('share')}>{t('cap.share')}</button>
          <button type="button" className="mx-btn" disabled={busy} onClick={() => finish('personal')}>{t('cap.personal')}</button>
          <button type="button" className="mx-btn mx-btn-ghost" disabled={busy} onClick={() => finish('discard')}>{t('cap.discard')}</button>
        </div>
      </>
    );
  }

  const opt = (k: SourceKind, title: string, sub: string) => (
    <button type="button" className={`mx-source${kind === k ? ' is-on' : ''}`} aria-pressed={kind === k} onClick={() => setKind(k)}>
      <b>{title}</b><span>{sub}</span>
    </button>
  );
  const summary = (d?: DiffInfo) => (d ? (d.files.length ? t('cap.files', { n: d.files.length, a: d.added, r: d.removed }) : t('cap.noChanges')) : '…');
  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('cap.title')}</h1></div>
      {draft && !draft.worth && <div className="mx-hint mx-tone-warning" role="status">{t('cap.notWorth', { reason: draft.reasonIfNot ?? '' })}</div>}
      <div className="mx-capture-grid">
        <section className="mx-panel">
          <h3 className="mx-panel-title">{t('cap.step1')}</h3>
          <div className="mx-sources">
            {opt('uncommitted', t('cap.uncommitted'), summary(info.uncommitted))}
            {opt('commit', t('cap.lastCommit'), info.commit?.commits[0] ? `${info.commit.commits[0].sha.slice(0, 7)} ${info.commit.commits[0].message.split('\n')[0]}` : summary(info.commit))}
            {opt('range', t('cap.range'), from ? `${from}..${to || 'HEAD'}` : t('cap.rangePick'))}
          </div>
          {kind === 'range' && (
            <div className="mx-form-grid">
              <div className="mx-field"><label htmlFor="cap-from">{t('cap.rangeFrom')}</label><input id="cap-from" className="mx-input mx-mono" value={from} onChange={(e) => setFrom(e.target.value)} placeholder="main" /></div>
              <div className="mx-field"><label htmlFor="cap-to">{t('cap.rangeTo')}</label><input id="cap-to" className="mx-input mx-mono" value={to} onChange={(e) => setTo(e.target.value)} /></div>
            </div>
          )}
        </section>
        <section className="mx-panel">
          <h3 className="mx-panel-title">{t('cap.step2')}</h3>
          <p className="mx-muted">{t('cap.sessionHint')}</p>
          {sessions.length === 0 ? <EmptyState title={t('cap.noSessions')} /> : (
            <ul className="mx-sessions">
              {sessions.slice(0, 12).map((x) => (
                <li key={x.id}>
                  <label className={`mx-session-row${sessionId === x.id ? ' is-on' : ''}`}>
                    <input type="checkbox" checked={sessionId === x.id} aria-label={x.title} onChange={(e) => setSessionId(e.target.checked ? x.id : '')} />
                    <Badge tone={x.tool === 'claude' ? 'primary' : 'neutral'}>{x.tool === 'claude' ? 'Claude Code' : 'Codex'}</Badge>
                    <span className="mx-session-title">{x.title}</span>
                    <span className="mx-muted">{when(x.at)} · {t('cap.turns', { n: x.turns })}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      <div className="mx-capture-bar">
        {left !== null && <span className={`mx-quota${left === 0 ? ' is-empty' : ''}`}>{t('cap.quota', { left, limit: quota!.limit })}</span>}
        <span className="mx-spacer" />
        {busy && <span className="mx-muted">{t('cap.generating')}</span>}
        <button type="button" className="mx-btn mx-btn-primary mx-btn-lg" disabled={busy || left === 0 || s.offline || (kind === 'range' && (!from || !to))} onClick={create}>{t('cap.create')}</button>
      </div>
    </>
  );
}
