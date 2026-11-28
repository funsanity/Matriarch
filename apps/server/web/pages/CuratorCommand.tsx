import { useState } from 'react';
import type { Id } from '@matriarch/shared/types';
import { Badge, EmptyState, useT, type Tone } from '@matriarch/shared/ui';
import { errorText, useSession } from '../app';
import { fmtTime, ProposalCard, type ProposalView } from '../proposals';

type CommandStatus = 'preview' | 'confirmed' | 'cancelled' | 'failed';
interface Command { id: Id; projectId: Id | null; text: string; status: CommandStatus; proposalIds: Id[]; reply: string; createdBy: Id; createdAt: string; decidedAt: string | null }
interface Entry { command: Command; proposals: ProposalView[]; reply: string; error?: string }

const STATUS_TONE: Record<CommandStatus, Tone> = { preview: 'warning', confirmed: 'success', cancelled: 'neutral', failed: 'danger' };

/** 对整理 AI 说：一句话下达整理指令；整理 AI 先给出操作预览，确认后执行（写入审计，可撤销）。 */
export function CuratorCommand() {
  const s = useSession();
  const t = useT();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [entries, setEntries] = useState<Entry[]>([]);

  const replace = (id: Id, patch: Partial<Entry>) => setEntries((xs) => xs.map((e) => (e.command.id === id ? { ...e, ...patch } : e)));
  const send = async () => {
    const value = text.trim();
    if (!value) return;
    setBusy(true);
    try {
      const r = await s.api.post<Entry>('/curator/commands', { text: value, projectId: s.projectId });
      setEntries((xs) => [...xs, { command: r.command, proposals: r.proposals ?? [], reply: r.reply ?? r.command.reply }]);
      setText('');
    } catch (err) {
      s.notify(errorText(err), 'danger');
    } finally {
      setBusy(false);
    }
  };
  const decide = async (e: Entry, action: 'confirm' | 'cancel') => {
    try {
      const r = await s.api.post<{ command: Command; proposals?: ProposalView[]; error?: string }>(`/curator/commands/${e.command.id}/${action}`);
      replace(e.command.id, { command: r.command, ...(r.proposals ? { proposals: r.proposals } : {}), ...(r.error ? { error: r.error } : {}) });
    } catch (err) {
      s.notify((err as { status?: number }).status === 409 ? t('rc.stale') : errorText(err), 'danger');
    }
  };

  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('cmd.title')}</h1></div>
      <p className="mx-muted">{t('cmd.hint')}</p>
      <div className="mx-cmd-log">
        {entries.length === 0 ? <EmptyState title={t('cmd.empty')} /> : entries.map((e) => (
          <section key={e.command.id} className="mx-panel mx-cmd">
            <div className="mx-meta">
              <b>{t('cmd.you')}</b><span className="mx-muted">{fmtTime(e.command.createdAt)}</span>
              <span className="mx-meta-spacer" />
              <Badge tone={STATUS_TONE[e.command.status]}>{t(`cmd.status.${e.command.status}`)}</Badge>
            </div>
            <p className="mx-pre">{e.command.text}</p>
            <div className="mx-cmd-reply">
              <b>{t('ai.role.curator')}</b>
              <p className="mx-pre">{e.reply}</p>
            </div>
            {e.error && <p className="mx-field-error" role="alert">{e.error}</p>}
            {e.proposals.length === 0 ? <p className="mx-muted">{t('cmd.noProposals')}</p> : e.proposals.map((p) => <ProposalCard key={p.id} p={p} />)}
            {e.command.status === 'preview' && (
              <div className="mx-detail-actions">
                {e.proposals.length > 0 && <button type="button" className="mx-btn mx-btn-primary" onClick={() => decide(e, 'confirm')}>{t('rc.apply')}</button>}
                <button type="button" className="mx-btn" onClick={() => decide(e, 'cancel')}>{t('common.cancel')}</button>
              </div>
            )}
          </section>
        ))}
      </div>
      <form className="mx-panel mx-cmd-input" onSubmit={(ev) => { ev.preventDefault(); send(); }}>
        <textarea className="mx-textarea" rows={3} aria-label={t('cmd.input')} placeholder={t('cmd.placeholder')} value={text} onChange={(ev) => setText(ev.target.value)}
          onKeyDown={(ev) => { if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); send(); } }} />
        <div className="mx-detail-actions">
          {busy && <span className="mx-muted">{t('cmd.sending')}</span>}
          <span className="mx-spacer" />
          <button type="submit" className="mx-btn mx-btn-primary" disabled={busy || !text.trim()}>{t('cmd.send')}</button>
        </div>
      </form>
    </>
  );
}
