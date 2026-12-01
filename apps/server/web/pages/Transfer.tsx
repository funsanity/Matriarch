import { useMemo, useRef, useState } from 'react';
import { Badge, useLang, useT } from '@matriarch/shared/ui';
import { HttpError } from '../api';
import { errorText, useSession } from '../app';

type Action = 'create' | 'migrate' | 'update' | 'unchanged' | 'conflict' | 'error';
interface RowError { code: string; params: Record<string, string | number>; message: string }
interface PlannedRow {
  sheet: string; row: number; action: Action; id: string | null; projectCode: string; title: string;
  changed: string[]; before?: Record<string, string>; errors: RowError[]; cells?: Record<string, string>;
  actionIfCreated?: Exclude<Action, 'error' | 'unchanged'>; systemVersion?: number;
}
interface Preview {
  token: string; expiresAt: string; counts: Record<Action, number>;
  missingProjects: string[]; missingTypes: string[]; missingLanguages: string[]; rows: PlannedRow[];
  /** 没有可识别表头而被忽略的工作表。 */
  ignoredSheets?: string[];
}
interface ApplyResult {
  created: number; migrated: number; updated: number; skipped: number;
  projectsCreated: string[]; typesCreated: string[]; languagesCreated: string[];
  staleSkipped: number; staleRows: { sheet: string; row: number; id: string | null }[];
}
type Need = 'createProjects' | 'createCatalog';
interface Opts { createProjects: boolean; createCatalog: boolean; overwriteConflicts: boolean }

const KNOWN_ERRORS = new Set([
  'DUPLICATE_ID', 'PROJECT_EMPTY', 'BAD_PROJECT_CODE', 'PROJECT_AMBIGUOUS', 'PROJECT_DELETED', 'OTHER_PROJECT', 'ENTRY_REMOVED', 'BAD_ID',
  'BAD_STATUS', 'TITLE_EMPTY', 'TITLE_TOO_LONG', 'SUMMARY_EMPTY', 'SUMMARY_TOO_LONG', 'TYPE_EMPTY', 'TYPE_MISSING', 'BAD_TYPE_NAME',
  'TYPE_AMBIGUOUS', 'LANGUAGE_MISSING', 'BAD_LANGUAGE_NAME', 'LANGUAGE_AMBIGUOUS', 'BAD_APPLIES_TO', 'EVIDENCE_JSON', 'EVIDENCE_FORMAT', 'CHECK_RULE_JSON', 'CHECK_RULE_INVALID',
  'BAD_EXPIRES_AT', 'PROJECT_MISSING',
]);
/** 文件级 / 请求级错误码：按 transfer.fileErr.* 本地化，其他错误照用服务端信息。 */
const FILE_ERRORS = new Set(['TOO_LARGE', 'BAD_FILE', 'FORBIDDEN', 'PREVIEW_EXPIRED', 'IMPORT_FAILED']);
const COLS = new Set(['id', 'project', 'version', 'status', 'type', 'languages', 'tags', 'title', 'summary', 'problem', 'cause', 'attempts', 'solution', 'verification', 'limits', 'files', 'errorSignatures', 'keywords', 'appliesTo', 'evidence', 'checkRule', 'expiresAt', 'author', 'updatedAt']);
const TONE: Record<Action, 'success' | 'primary' | 'warning' | 'neutral' | 'danger'> = { create: 'success', migrate: 'primary', update: 'primary', conflict: 'warning', unchanged: 'neutral', error: 'danger' };
const ROW_CAP = 200;

/** 只因"类型 / 语言 / 项目不存在"而被挡住的行：勾选对应的自动创建即可。 */
const optionRow = (r: PlannedRow) => r.action === 'error' && !!r.actionIfCreated;
const hardError = (r: PlannedRow) => r.action === 'error' && !r.actionIfCreated;

/** 根据行与选项算出：哪些行会真正执行、需要勾选哪些自动创建。 */
export function analyze(p: Preview, overwrite: boolean) {
  const missing = new Set(p.missingProjects.map((x) => x.toLowerCase()));
  const needs = new Set<Need>();
  let hard = 0;
  let optionRows = 0;
  for (const r of p.rows) {
    if (hardError(r)) { hard++; continue; }
    const act = optionRow(r) ? r.actionIfCreated! : r.action;
    if (optionRow(r)) optionRows++;
    const runs = act === 'create' || act === 'migrate' || act === 'update' || (act === 'conflict' && overwrite);
    if (!runs) continue;
    if (optionRow(r)) needs.add('createCatalog');
    if (missing.has(r.projectCode.toLowerCase())) needs.add('createProjects');
  }
  return { hard, optionRows, needs };
}

function useRowText() {
  const t = useT();
  return (e: RowError) => (KNOWN_ERRORS.has(e.code) ? t(`transfer.err.${e.code}`, e.params) : e.message);
}

export function fileErrText(err: unknown, t: ReturnType<typeof useT>): string {
  if (err instanceof HttpError && FILE_ERRORS.has(err.code)) {
    const d = (err.data ?? {}) as { sheet?: string; row?: number; detail?: string };
    // IMPORT_FAILED 需要工作表 / 行号；旧服务端没给时退回服务端原文
    if (err.code === 'IMPORT_FAILED' && (d.sheet === undefined || d.row === undefined)) return `${err.message} ${t('transfer.failedNoChange')}`;
    return t(`transfer.fileErr.${err.code}`, { sheet: d.sheet ?? '', row: d.row ?? '', detail: d.detail ?? err.message });
  }
  return errorText(err);
}

function conflictWhy(r: PlannedRow, t: ReturnType<typeof useT>): string {
  const v = r.cells?.version;
  if (v === undefined) return t('transfer.conflict.noVersion');
  if (!/^\d+$/.test(v.trim())) return t('transfer.conflict.badVersion');
  return t('transfer.conflict.stale', { version: v.trim(), system: r.systemVersion ?? '?' });
}

function RowItem({ r, overwrite }: { r: PlannedRow; overwrite: boolean }) {
  const t = useT();
  const errText = useRowText();
  const label = (k: string) => (COLS.has(k) ? t(`transfer.col.${k}`) : k);
  const optional = optionRow(r);
  const shown: Action = optional ? r.actionIfCreated! : r.action;
  const diff = r.changed.length > 0 && (r.action === 'update' || r.action === 'conflict' || optional);
  return (
    <li className="mx-transfer-row" data-action={r.action}>
      <div className="mx-transfer-row-head">
        <span className="mx-muted">#{r.row}</span>
        {optional ? <Badge tone="warning">{t('transfer.needsCreate')}</Badge> : <Badge tone={TONE[r.action]}>{t(`transfer.action.${r.action}`)}</Badge>}
        {optional && <Badge tone={TONE[shown]}>{t(`transfer.action.${shown}`)}</Badge>}
        <strong>{r.title || '—'}</strong>
        <span className="mx-muted">{r.projectCode}</span>
        {r.changed.length > 0 && <span className="mx-muted">{t('transfer.changedCols')}{r.changed.map(label).join('、')}</span>}
      </div>
      {r.action === 'conflict' && (
        <p className="mx-hint">{t('transfer.conflict.explain')} {conflictWhy(r, t)} {overwrite ? t('transfer.conflict.willOverwrite') : t('transfer.conflict.willSkip')}</p>
      )}
      {r.errors.map((e, i) => <p key={i} className={optional ? 'mx-hint' : 'mx-field-error'}>{errText(e)}</p>)}
      {diff && (
        <details className="mx-transfer-diff">
          <summary>{t('transfer.diff')}</summary>
          <table className="mx-table">
            <thead><tr><th>{t('transfer.diff.field')}</th><th>{t('transfer.diff.before')}</th><th>{t('transfer.diff.after')}</th></tr></thead>
            <tbody>
              {r.changed.map((k) => (
                <tr key={k}><td>{label(k)}</td><td><pre className="mx-transfer-cell">{r.before?.[k] ?? ''}</pre></td><td><pre className="mx-transfer-cell">{r.cells?.[k] ?? ''}</pre></td></tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </li>
  );
}

function download(blob: Blob, filename: string) {
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch {
    // 非浏览器环境（测试）：忽略
  }
}

/** 知识库 Excel 导出 / 导入（仅人类管理员）。 */
export function Transfer() {
  const s = useSession();
  const t = useT();
  const [lang] = useLang();
  const errText = useRowText();
  const realProjects = s.projects.filter((p) => !p.builtin);
  const currentBuiltin = s.projects.find((p) => p.id === s.projectId)?.builtin ?? false;
  const [picked, setPicked] = useState<Set<string>>(new Set(currentBuiltin ? [] : [s.projectId]));
  const [includePublic, setIncludePublic] = useState(currentBuiltin);
  const [exporting, setExporting] = useState(false);

  const [fileName, setFileName] = useState('');
  const [lastFile, setLastFile] = useState<File | null>(null);
  const reqSeq = useRef(0);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [opts, setOpts] = useState<Opts>({ createProjects: false, createCatalog: false, overwriteConflicts: false });
  const [applying, setApplying] = useState(false);
  const [result, setResult] = useState<ApplyResult | null>(null);
  const [failure, setFailure] = useState<{ text: string; kind: 'expired' | 'failed' | 'blocked' | 'other'; rows?: (PlannedRow & { needs: Need[] })[] } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const doExport = async () => {
    setExporting(true);
    try {
      const q = `projects=${encodeURIComponent([...picked].join(','))}&includePublic=${includePublic ? 1 : 0}&lang=${lang}`;
      const { blob, filename } = await s.api.download(`/transfer/export?${q}`);
      download(blob, filename);
      s.notify(t('transfer.export.done'));
    } catch (err) {
      s.notify(fileErrText(err, t), 'danger');
    } finally {
      setExporting(false);
    }
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    const seq = ++reqSeq.current;
    setFileName(file.name);
    setLastFile(file);
    setPreview(null);
    setResult(null);
    setFailure(null);
    setPreviewing(true);
    try {
      const bytes = await file.arrayBuffer();
      const p = await s.api.upload<Preview>('/transfer/import/preview', bytes);
      if (seq === reqSeq.current) setPreview(p);
    } catch (err) {
      if (seq === reqSeq.current) setFailure({ text: fileErrText(err, t), kind: 'other' });
    } finally {
      if (seq === reqSeq.current) setPreviewing(false);
    }
  };

  const info = useMemo(() => (preview ? analyze(preview, opts.overwriteConflicts) : null), [preview, opts.overwriteConflicts]);
  const missingNeeds = info ? [...info.needs].filter((n) => !opts[n]) : [];
  const canApply = !!preview && !!info && info.hard === 0 && missingNeeds.length === 0 && !applying;

  const apply = async () => {
    if (!preview) return;
    setApplying(true);
    setFailure(null);
    try {
      setResult(await s.api.post<ApplyResult>('/transfer/import/apply', { token: preview.token, ...opts }));
      setPreview(null);
      if (fileRef.current) fileRef.current.value = '';
    } catch (err) {
      if (err instanceof HttpError && err.status === 410) { setPreview(null); setFailure({ text: t('transfer.fileErr.PREVIEW_EXPIRED'), kind: 'expired' }); }
      else if (err instanceof HttpError && err.code === 'PREVIEW_HAS_ERRORS') setFailure({ text: t('transfer.blocked'), kind: 'blocked', rows: err.data?.rows ?? [] });
      else if (err instanceof HttpError && err.code === 'IMPORT_FAILED') setFailure({ text: fileErrText(err, t), kind: 'failed' });
      else setFailure({ text: fileErrText(err, t), kind: 'other' });
    } finally {
      setApplying(false);
    }
  };

  const grouped = useMemo(() => {
    const m = new Map<string, PlannedRow[]>();
    for (const r of preview?.rows ?? []) {
      if (r.action === 'unchanged') continue;
      (m.get(r.sheet) ?? m.set(r.sheet, []).get(r.sheet)!).push(r);
    }
    const rank = (r: PlannedRow) => (hardError(r) ? 0 : optionRow(r) ? 1 : r.action === 'conflict' ? 2 : 3);
    return [...m.entries()].map(([k, rows]) => [k, rows.map((r, i) => ({ r, i })).sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i).map((x) => x.r)] as [string, PlannedRow[]]);
  }, [preview]);

  // 只因缺类型 / 语言而报错、补齐后会是冲突的行也要能选择覆盖
  const hasConflicts = !!preview && (preview.counts.conflict > 0 || preview.rows.some((r) => r.actionIfCreated === 'conflict'));
  const toggleProject = (id: string) => setPicked((p) => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const optionLabel = (n: Need) => t(n === 'createProjects' ? 'transfer.opt.createProjects' : 'transfer.opt.createCatalog');

  return (
    <>
      <div className="mx-page-head"><h1 className="mx-page-title">{t('transfer.title')}</h1></div>
      <section className="mx-panel">
        <p>{t('transfer.intro')}</p>
        <p className="mx-hint">{t('transfer.limits')} {t('transfer.humanOnly')}</p>
      </section>

      <section className="mx-panel">
        <h2 className="mx-panel-title">{t('transfer.export.title')}</h2>
        <div className="mx-transfer-projects">
          {realProjects.map((p) => (
            <label key={p.id} className="mx-check"><input type="checkbox" checked={picked.has(p.id)} onChange={() => toggleProject(p.id)} />{p.name}</label>
          ))}
          <label className="mx-check"><input type="checkbox" checked={includePublic} onChange={(e) => setIncludePublic(e.target.checked)} />{t('transfer.export.public')}</label>
        </div>
        <p className="mx-hint">{t('transfer.export.hint')}</p>
        <button type="button" className="mx-btn mx-btn-primary" disabled={exporting || (picked.size === 0 && !includePublic)} onClick={doExport}>{t('transfer.export.btn')}</button>
      </section>

      <section className="mx-panel">
        <h2 className="mx-panel-title">{t('transfer.import.title')}</h2>
        <input ref={fileRef} type="file" accept=".xlsx" aria-label={t('transfer.import.pick')} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; onFile(f); }} />
        {fileName && <span className="mx-muted"> {fileName}</span>}
        {lastFile && <button type="button" className="mx-btn mx-btn-sm" disabled={previewing || applying} onClick={() => onFile(lastFile)}>{t('transfer.repreview')}</button>}
        {previewing && <p className="mx-muted">{t('transfer.previewing')}</p>}

        {failure && (
          <div className="mx-transfer-failure" role="alert">
            <p className="mx-field-error">{failure.text}</p>
            {failure.rows && failure.rows.length > 0 && (
              <ul className="mx-transfer-rows">
                {failure.rows.map((r, i) => (
                  <li key={i} className="mx-transfer-row">
                    <span className="mx-muted">{r.sheet} #{r.row}</span> <strong>{r.title || '—'}</strong>
                    {r.errors.map((e, j) => <p key={j} className="mx-field-error">{errText(e)}</p>)}
                    {r.needs.length > 0 && <p className="mx-hint">{t('transfer.needTick', { options: r.needs.map(optionLabel).join('、') })}</p>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {preview && info && (
          <>
            <p className="mx-muted">{t('transfer.expiresHint')}</p>
            <div className="mx-transfer-counts">
              {(['create', 'migrate', 'update', 'conflict', 'unchanged'] as Action[]).map((a) => (
                <Badge key={a} tone={TONE[a]}>{t(`transfer.action.${a}`)} {preview.counts[a]}</Badge>
              ))}
              <Badge tone="warning" title={t('transfer.needsCreate.title')}>{t('transfer.needsCreate')} {info.optionRows}</Badge>
              <Badge tone="danger">{t('transfer.hardErrors')} {info.hard}</Badge>
            </div>

            {(preview.ignoredSheets?.length ?? 0) > 0 && (
              <p className="mx-field-error">{t('transfer.ignoredSheets', { sheets: preview.ignoredSheets!.join('、') })}</p>
            )}

            {(preview.missingProjects.length > 0 || preview.missingTypes.length > 0 || preview.missingLanguages.length > 0 || hasConflicts) && (
              <div className="mx-transfer-options">
                {preview.missingProjects.length > 0 && (
                  <label className="mx-check"><input type="checkbox" checked={opts.createProjects} onChange={(e) => setOpts({ ...opts, createProjects: e.target.checked })} />{t('transfer.opt.createProjects')}：{preview.missingProjects.join('、')}</label>
                )}
                {(preview.missingTypes.length > 0 || preview.missingLanguages.length > 0) && (
                  <label className="mx-check"><input type="checkbox" checked={opts.createCatalog} onChange={(e) => setOpts({ ...opts, createCatalog: e.target.checked })} />{t('transfer.opt.createCatalog')}：{[...preview.missingTypes, ...preview.missingLanguages].join('、')}</label>
                )}
                {hasConflicts && (
                  <label className="mx-check"><input type="checkbox" checked={opts.overwriteConflicts} onChange={(e) => setOpts({ ...opts, overwriteConflicts: e.target.checked })} />{t('transfer.opt.overwrite')}</label>
                )}
              </div>
            )}

            {grouped.map(([sheet, rows]) => (
              <div key={sheet} className="mx-transfer-sheet">
                <h3>{sheet} <span className="mx-muted">({rows.length})</span></h3>
                <ul className="mx-transfer-rows">
                  {rows.slice(0, ROW_CAP).map((r) => <RowItem key={`${r.sheet}:${r.row}`} r={r} overwrite={opts.overwriteConflicts} />)}
                </ul>
                {rows.length > ROW_CAP && <p className="mx-muted">{t('transfer.rowCap', { n: ROW_CAP, total: rows.length })}</p>}
              </div>
            ))}

            {info.hard > 0 && <p className="mx-field-error">{t('transfer.blockedByErrors', { n: info.hard })}</p>}
            {info.hard === 0 && missingNeeds.length > 0 && <p className="mx-field-error">{t('transfer.needTick', { options: missingNeeds.map(optionLabel).join('、') })}</p>}
            <button type="button" className="mx-btn mx-btn-primary" disabled={!canApply} onClick={apply}>{t('transfer.confirm')}</button>
          </>
        )}

        {result && (
          <div className="mx-transfer-result" role="status">
            <h3>{t('transfer.result.title')}</h3>
            <p>{t('transfer.result.counts', { created: result.created, migrated: result.migrated, updated: result.updated, skipped: result.skipped })}</p>
            {(result.projectsCreated.length > 0 || result.typesCreated.length > 0 || result.languagesCreated.length > 0) && (
              <p className="mx-muted">{t('transfer.result.created', { projects: result.projectsCreated.join('、') || '—', types: result.typesCreated.join('、') || '—', languages: result.languagesCreated.join('、') || '—' })}</p>
            )}
            {result.staleSkipped > 0 && (
              <p className="mx-field-error">{t('transfer.result.stale', { n: result.staleSkipped })}
                {result.staleRows.length > 0 && <span className="mx-muted"> {result.staleRows.slice(0, 20).map((x) => `${x.sheet} #${x.row}`).join('、')}</span>}
              </p>
            )}
          </div>
        )}
      </section>
    </>
  );
}
