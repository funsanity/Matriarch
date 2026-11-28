import { useState, type ReactNode } from 'react';
import type { Id, Memory } from '../../src/types';
import { useT } from '../i18n';
import { AttemptsTimeline } from './AttemptsTimeline';
import { Badge, STATUS_TONE } from './Badge';
import { EmptyState } from './EmptyState';
import { Tabs } from './Tabs';

export type DetailTab = 'body' | 'source' | 'versions' | 'thread' | 'reads' | 'social' | 'review';

export interface MemoryExtras {
  authorName?: string;
  approverName?: string;
  typeName?: string;
  languageNames?: string[];
  /** 问题线成员；likes 为这次经历自己的点赞数 */
  thread?: { id: Id; title: string; createdAt: string; status: string; likes?: number }[];
  /** 整条问题线累计点赞（同一个人只算一次） */
  threadLikes?: number;
  versions?: { version: number; actor: { kind: string; memberId?: string; role?: string; name?: string }; createdAt: string }[];
  reads?: { memberName: string; at: string; reason?: string; kind?: string }[];
  feedback?: { useful: number; useless: number; wrong: number };
  avoided?: number;
  likes?: { total: number; inherited: number; likers: { id: Id; name: string; at: string }[] };
  favorite?: boolean;
}

const fmt = (iso: string) => iso.replace('T', ' ').slice(0, 16);

function Section({ title, children, accent }: { title: string; children: ReactNode; accent?: boolean }) {
  return (
    <section className={`mx-section${accent ? ' is-accent' : ''}`}>
      <h5>{title}</h5>
      {children}
    </section>
  );
}

function Para({ text }: { text: string }) {
  return <p className="mx-pre">{text}</p>;
}

/** 记忆详情：正文（试错时间线）、来源与审查、版本、问题线、读取与反馈、点赞与收藏。
 *  panels：按标签替换内容（如后台的版本对比与回滚）；提供 panels.review 时才显示"复审记录"标签。 */
export function MemoryDetail({ memory: m, extras = {}, actions, onTabChange, initialTab = 'body', panels = {} }: {
  memory: Memory;
  extras?: MemoryExtras;
  actions?: ReactNode;
  onTabChange?(tab: DetailTab): void;
  initialTab?: DetailTab;
  panels?: Partial<Record<DetailTab, ReactNode>>;
}) {
  const t = useT();
  const [tab, setTab] = useState<DetailTab>(initialTab);
  const change = (k: DetailTab) => {
    setTab(k);
    onTabChange?.(k);
  };
  const fb = extras.feedback;
  return (
    <article className="mx-detail">
      <header className="mx-detail-head">
        <div className="mx-meta">
          <Badge tone={STATUS_TONE[m.status]}>{t(`status.${m.status}`)}</Badge>
          {extras.typeName && <Badge tone="primary">{extras.typeName}</Badge>}
          {extras.languageNames?.map((l) => <Badge key={l}>{l}</Badge>)}
          {m.tags.map((x) => <Badge key={x}>#{x}</Badge>)}
          <span className="mx-meta-spacer" />
          <span className="mx-muted">{t('detail.version', { n: m.version })} · {t('detail.updated')} {fmt(m.updatedAt)}</span>
        </div>
        <h2 className="mx-detail-title">{m.title}</h2>
        <p className="mx-detail-summary">{m.summary}</p>
        {actions && <div className="mx-detail-actions">{actions}</div>}
      </header>

      <Tabs<DetailTab>
        active={tab}
        onChange={change}
        tabs={[
          { key: 'body', label: t('detail.tab.body') },
          { key: 'source', label: t('detail.tab.source') },
          { key: 'versions', label: t('detail.tab.versions'), count: extras.versions?.length },
          { key: 'thread', label: t('detail.tab.thread'), count: extras.thread?.length },
          { key: 'reads', label: t('detail.tab.reads'), count: extras.reads?.length },
          { key: 'social', label: t('detail.tab.social'), count: extras.likes?.total },
          ...(panels.review !== undefined ? [{ key: 'review' as const, label: t('detail.tab.review') }] : []),
        ]}
      />

      <div className="mx-detail-panel" role="tabpanel">
        {panels[tab] !== undefined ? panels[tab] : <>
        {tab === 'body' && (
          <>
            {m.body.problem && <Section title={t('body.problem')}><Para text={m.body.problem} /></Section>}
            {m.body.cause && <Section title={t('body.cause')}><Para text={m.body.cause} /></Section>}
            <Section title={t('body.attempts')}><AttemptsTimeline text={m.body.attempts} /></Section>
            {m.body.solution && <Section title={t('body.solution')} accent><Para text={m.body.solution} /></Section>}
            <Section title={t('body.verification')}><Para text={m.body.verification} /></Section>
            {m.body.limits && <Section title={t('body.limits')}><Para text={m.body.limits} /></Section>}
            <Section title={t('detail.triggers')}>
              <dl className="mx-kv">
                {m.triggers.files.length > 0 && <><dt>{t('detail.files')}</dt><dd>{m.triggers.files.map((f) => <code key={f}>{f}</code>)}</dd></>}
                {m.triggers.errorSignatures.length > 0 && <><dt>{t('detail.errors')}</dt><dd>{m.triggers.errorSignatures.map((e) => <code key={e}>{e}</code>)}</dd></>}
                {m.triggers.keywords.length > 0 && <><dt>{t('detail.keywords')}</dt><dd>{m.triggers.keywords.join('、')}</dd></>}
                {m.appliesTo.length > 0 && <><dt>{t('detail.appliesTo')}</dt><dd>{m.appliesTo.map((a) => <code key={a.pkg}>{a.pkg} {a.range}</code>)}</dd></>}
              </dl>
            </Section>
          </>
        )}

        {tab === 'source' && (
          <>
            <div className="mx-score">
              <span className="mx-score-label">{t('detail.reviewScore')}</span>
              <span className={`mx-score-value${m.review.score >= 85 ? ' is-good' : ''}`}>{m.review.score}</span>
              <span className="mx-muted">{t('detail.reviewModel')}：{m.review.model}</span>
            </div>
            {m.review.comments && <Section title={t('detail.reviewComments')}><Para text={m.review.comments} /></Section>}
            <dl className="mx-kv">
              <dt>{t('detail.author')}</dt><dd>{extras.authorName ?? m.authorId}</dd>
              <dt>{t('detail.tool')}</dt><dd>{m.tool ?? '—'}</dd>
              <dt>{t('detail.source')}</dt><dd>{t(`source.${m.source.kind}`)}{m.source.ref && <code>{m.source.ref}</code>}</dd>
              <dt>{t('detail.approvedBy')}</dt><dd>{m.approvedBy === 'system:type-policy' ? t('detail.approvedByPolicy') : extras.approverName ?? m.approvedBy ?? '—'}</dd>
              <dt>{t('detail.created')}</dt><dd>{fmt(m.createdAt)}</dd>
              {m.expiresAt && <><dt>{t('detail.expires')}</dt><dd>{fmt(m.expiresAt)}</dd></>}
              {m.mergedInto && <><dt>{t('detail.mergedInto')}</dt><dd><code>{m.mergedInto}</code></dd></>}
              <dt>{t('detail.evidence')}</dt>
              <dd>{m.evidence.map((e) => <code key={e.path + (e.lines ?? '')}>{e.path}{e.lines ? `:${e.lines}` : ''}{e.commit ? ` @${e.commit.slice(0, 7)}` : ''}</code>)}</dd>
            </dl>
          </>
        )}

        {tab === 'versions' && (extras.versions?.length ? (
          <ol className="mx-list">
            {extras.versions.map((v) => (
              <li key={v.version}><b>{t('detail.version', { n: v.version })}</b><span className="mx-muted">{v.actor.name ?? v.actor.role ?? v.actor.kind} · {fmt(v.createdAt)}</span></li>
            ))}
          </ol>
        ) : <EmptyState title={t('detail.noVersions')} />)}

        {tab === 'thread' && (extras.thread?.length ? (
          <>
            {extras.threadLikes !== undefined && <div className="mx-feedback"><span className="mx-fb mx-tone-primary">{t('detail.threadLikes', { n: extras.threadLikes })}</span></div>}
            <ol className="mx-timeline mx-thread">
              {[...extras.thread].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((x) => (
                <li key={x.id} className={`mx-timeline-node${x.id === m.id ? ' is-root' : ''}`}>
                  <span className="mx-timeline-dot" aria-hidden="true" />
                  <div className="mx-timeline-body">
                    <span className="mx-muted">{fmt(x.createdAt)}</span>
                    {x.status && x.status !== 'active' && <Badge tone={STATUS_TONE[x.status]}>{t(`status.${x.status}`)}</Badge>}
                    {x.likes !== undefined && <span className="mx-meta-num" title={t('detail.likes')}>▲ {x.likes}</span>}
                    <p>{x.title}</p>
                  </div>
                </li>
              ))}
            </ol>
          </>
        ) : <EmptyState title={t('detail.noThread')} />)}

        {tab === 'reads' && (
          <>
            <div className="mx-feedback">
              <span className="mx-fb mx-tone-success">{t('detail.useful')} <b>{fb?.useful ?? 0}</b></span>
              <span className="mx-fb mx-tone-neutral">{t('detail.useless')} <b>{fb?.useless ?? 0}</b></span>
              <span className="mx-fb mx-tone-danger">{t('detail.wrong')} <b>{fb?.wrong ?? 0}</b></span>
              <span className="mx-fb mx-tone-primary">{t('detail.avoided')} <b>{extras.avoided ?? 0}</b></span>
            </div>
            {extras.reads?.length ? (
              <ul className="mx-list">
                {extras.reads.map((r, i) => <li key={i}><b>{r.memberName}</b>{r.reason && <span className="mx-reason">{r.reason}</span>}<span className="mx-muted">{fmt(r.at)}</span></li>)}
              </ul>
            ) : <EmptyState title={t('detail.noReads')} />}
          </>
        )}

        {tab === 'social' && (
          <>
            <div className="mx-feedback">
              <span className="mx-fb mx-tone-primary">{t('detail.likes')} <b>{extras.likes?.total ?? 0}</b></span>
              {extras.favorite && <span className="mx-fb mx-tone-warning">★ {t('detail.favorited')}</span>}
            </div>
            {extras.likes?.inherited ? <p className="mx-muted">{t('detail.inheritedLikes', { n: extras.likes.inherited })}</p> : null}
            {extras.likes?.likers.length ? (
              <ul className="mx-list">{extras.likes.likers.map((l) => <li key={l.id}><b>{l.name}</b><span className="mx-muted">{fmt(l.at)}</span></li>)}</ul>
            ) : <EmptyState title={t('detail.noLikes')} />}
          </>
        )}
        </>}
      </div>
    </article>
  );
}
