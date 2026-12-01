import type { Database } from 'bun:sqlite';
import type { AppliesTo, CheckRule, Evidence, Id, Member, Memory, MemoryType } from '@matriarch/shared/types';
import { actorOf, audit } from '../audit/log';
import { createLanguage } from '../catalog/languages';
import { createProject, getProject, projectFromRow, publicProjectId, type Project } from '../catalog/projects';
import { createType, expiresAtFor, getType, getTypeByName, listTypes } from '../catalog/types';
import { CATALOG_NAME_MAX, PROJECT_CODE_RE } from '../catalog/validate';
import { HttpError, httpError } from '../http/errors';
import { deferEmits, getMemory, insertMemory, ULID_RE, updateMemory, type MemoryPatch, type NewMemory } from '../memories/store';
import { EvidenceSchema, SUMMARY_MAX, TITLE_MAX } from '../memories/validate';
import { validateRule } from '../rules/validate';
import { COLUMNS, headerKey, normalizeCell, parseStatus, type ColumnKey, type ExportStatus, type RowCells } from './columns';
import { memoryToCells } from './export';
import { readWorkbook } from './xlsx';

/** 单文件上限 20 MB；行数 / 列数上限在 readWorkbook 里（MAX_IMPORT_ROWS / MAX_IMPORT_COLS）。 */
export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
export const PREVIEW_TTL_MS = 10 * 60 * 1000;

export type RowAction = 'create' | 'migrate' | 'update' | 'unchanged' | 'conflict' | 'error';

/** 行错误代码（客户端按代码 + params 走 i18n；message 为中文原文）。 */
export type RowErrorCode =
  | 'DUPLICATE_ID' | 'PROJECT_EMPTY' | 'BAD_PROJECT_CODE' | 'PROJECT_AMBIGUOUS' | 'PROJECT_DELETED' | 'OTHER_PROJECT'
  | 'ENTRY_REMOVED' | 'BAD_ID' | 'BAD_STATUS' | 'TITLE_EMPTY' | 'TITLE_TOO_LONG' | 'SUMMARY_EMPTY' | 'SUMMARY_TOO_LONG'
  | 'TYPE_EMPTY' | 'TYPE_MISSING' | 'BAD_TYPE_NAME' | 'TYPE_AMBIGUOUS' | 'LANGUAGE_MISSING' | 'BAD_LANGUAGE_NAME' | 'LANGUAGE_AMBIGUOUS'
  | 'BAD_APPLIES_TO'
  | 'EVIDENCE_JSON' | 'EVIDENCE_FORMAT' | 'CHECK_RULE_JSON' | 'CHECK_RULE_INVALID' | 'BAD_EXPIRES_AT'
  /** 只出现在执行导入的 422 响应里：项目不存在且未勾选"自动创建项目"。 */
  | 'PROJECT_MISSING';
export interface RowError { code: RowErrorCode; params: Record<string, string | number>; message: string }
const err = (code: RowErrorCode, message: string, params: Record<string, string | number> = {}): RowError => ({ code, params, message });

export interface PlannedRow {
  sheet: string;
  /** Excel 行号（表头为第 1 行）。 */
  row: number;
  action: RowAction;
  id: Id | null;
  /** 匹配到已有项目时为系统里的项目代码（大小写以系统为准），否则为表中代码。 */
  projectCode: string;
  title: string;
  /** 与系统不同的可导入列（update / conflict 行；也用于因缺类型 / 语言而报错的已有条目）。 */
  changed: ColumnKey[];
  /** changed 各列在系统里的值（已规范化），用于字段级差异；表中新值见 cells。 */
  before?: Partial<RowCells>;
  errors: RowError[];
  /**
   * 该表格行出现的全部可识别列，已按 normalizeCell 规范化；表中没有的列不出现（执行时保持系统原值）。
   * HTTP 响应里 unchanged 行省略此字段（服务端保存的预览里仍有）。
   */
  cells: RowCells;
  /**
   * 只因"类型 / 语言不存在"而报错的行：若执行时选择自动创建缺失的类型和语言，该行应执行的动作。
   * 其他行不带此字段。
   */
  actionIfCreated?: Exclude<RowAction, 'error' | 'unchanged'>;
  /** 编号在本服务器已存在（且属于同一项目、未删除）时，分类时看到的系统版本；执行时据此判断预览后是否被改过。 */
  systemVersion?: number;
}
export interface ImportPreview {
  token: string;
  expiresAt: string;
  counts: Record<RowAction, number>;
  missingProjects: string[];
  missingTypes: string[];
  missingLanguages: string[];
  /** 没有可识别表头、因而整张被忽略的工作表名（至少有一张表被识别时才会出现）。 */
  ignoredSheets: string[];
  rows: PlannedRow[];
}

/** 参与比较的列：可导入列中除编号与项目（这两列决定匹配本身）。 */
const COMPARE = COLUMNS.filter((c) => c.importable && c.key !== 'id' && c.key !== 'project').map((c) => c.key);
const BODY_KEYS = ['problem', 'cause', 'attempts', 'solution', 'verification', 'limits'] as const;

const lines = (s: string | undefined): string[] => (s ?? '').split('\n').map((x) => x.trim()).filter(Boolean);
/** 自动创建的类型 / 语言名须满足目录路由的规则（去空白后 1–40 字）。 */
const validCatalogName = (name: string) => name.length >= 1 && name.length <= CATALOG_NAME_MAX;

/** 一行表格解析出的字段（只含表中出现的列）。Task 5 在创建缺失的类型 / 语言之后再调用一次以拿到 id。 */
export interface ParsedFields {
  typeId?: Id;
  languageIds?: Id[];
  tags?: string[];
  title?: string;
  summary?: string;
  body?: Partial<Record<(typeof BODY_KEYS)[number], string>>;
  triggers?: Partial<{ files: string[]; errorSignatures: string[]; keywords: string[] }>;
  appliesTo?: AppliesTo[];
  evidence?: Evidence[];
  checkRule?: CheckRule | null;
  expiresAt?: string | null;
}
export interface ParseResult {
  fields: ParsedFields;
  /** 非"缺失目录"类错误（格式、长度、JSON、规则、类型 / 语言名格式等）。 */
  errors: RowError[];
  /** 格式合法但不存在的类型名 / 语言名（可自动创建）。 */
  missingType: string | null;
  missingLanguages: string[];
}

/**
 * 按名称找类型 / 语言（与 matchProject 一致）：先精确匹配；否则不分大小写，唯一则用之，多个 → ambiguous。
 * 只差大小写的名称不算"不存在"，因此不会被自动创建成近似重复项。
 */
type CatalogMatch = { kind: 'found'; id: Id } | { kind: 'ambiguous'; names: string[] } | { kind: 'none' };
function matchCatalog(db: Database, table: 'memory_types' | 'languages', name: string): CatalogMatch {
  const all = db.query(`select id, name from ${table} where lower(name) = lower(?)`).all(name) as { id: Id; name: string }[];
  const exact = all.find((x) => x.name === name);
  if (exact) return { kind: 'found', id: exact.id };
  if (all.length === 1) return { kind: 'found', id: all[0]!.id };
  if (all.length > 1) return { kind: 'ambiguous', names: all.map((x) => x.name).sort() };
  return { kind: 'none' };
}

/**
 * 适用版本的一行：含 Tab 时按第一个 Tab 拆分（包名可含空格）；否则按第一段空白拆分；只有包名 → 版本范围为空。
 * 与 export.ts appliesToLine 互逆。包名为空 → null。
 */
export function parseAppliesToLine(line: string): AppliesTo | null {
  const tab = line.indexOf('\t');
  if (tab >= 0) {
    const pkg = line.slice(0, tab).trim();
    return pkg ? { pkg, range: line.slice(tab + 1).trim() } : null;
  }
  const m = /^(\S+)(?:\s+(.*))?$/.exec(line.trim());
  return m ? { pkg: m[1]!, range: (m[2] ?? '').trim() } : null;
}

/**
 * 解析并校验一行（cells 已规范化）。`required`：新增 / 迁移时标题、摘要、类型必填（列缺失也算空）；
 * 修改时只校验表中出现的列。
 */
export function parseRowCells(db: Database, cells: RowCells, required: boolean): ParseResult {
  const has = (k: ColumnKey) => cells[k] !== undefined;
  const f: ParsedFields = {};
  const errors: RowError[] = [];
  let missingType: string | null = null;
  const missingLanguages: string[] = [];

  if (required || has('title')) {
    const v = cells.title ?? '';
    if (!v) errors.push(err('TITLE_EMPTY', '标题不能为空'));
    else if (v.length > TITLE_MAX) errors.push(err('TITLE_TOO_LONG', `标题超过 ${TITLE_MAX} 字`, { max: TITLE_MAX }));
    else f.title = v;
  }
  if (required || has('summary')) {
    const v = cells.summary ?? '';
    if (!v) errors.push(err('SUMMARY_EMPTY', '摘要不能为空'));
    else if (v.length > SUMMARY_MAX) errors.push(err('SUMMARY_TOO_LONG', `摘要超过 ${SUMMARY_MAX} 字`, { max: SUMMARY_MAX }));
    else f.summary = v;
  }
  if (required || has('type')) {
    const name = cells.type ?? '';
    if (!name) errors.push(err('TYPE_EMPTY', '类型不能为空'));
    else {
      const t = matchCatalog(db, 'memory_types', name);
      if (t.kind === 'found') f.typeId = t.id;
      else if (t.kind === 'ambiguous') errors.push(err('TYPE_AMBIGUOUS', `类型名只差大小写，无法确定：${t.names.join('、')}`, { name, matches: t.names.join(', ') }));
      else if (!validCatalogName(name)) errors.push(err('BAD_TYPE_NAME', `类型名不合法（最多 ${CATALOG_NAME_MAX} 字）：${name}`, { name, max: CATALOG_NAME_MAX }));
      else missingType = name;
    }
  }
  if (has('languages')) {
    const ids: Id[] = [];
    for (const name of lines(cells.languages)) {
      const l = matchCatalog(db, 'languages', name);
      if (l.kind === 'found') ids.push(l.id);
      else if (l.kind === 'ambiguous') errors.push(err('LANGUAGE_AMBIGUOUS', `语言名只差大小写，无法确定：${l.names.join('、')}`, { name, matches: l.names.join(', ') }));
      else if (!validCatalogName(name)) errors.push(err('BAD_LANGUAGE_NAME', `语言名不合法（最多 ${CATALOG_NAME_MAX} 字）：${name}`, { name, max: CATALOG_NAME_MAX }));
      else if (!missingLanguages.some((x) => x.toLowerCase() === name.toLowerCase())) missingLanguages.push(name);
    }
    f.languageIds = ids;
  }
  if (has('tags')) f.tags = lines(cells.tags);
  for (const k of BODY_KEYS) if (has(k)) (f.body ??= {})[k] = cells[k]!;
  for (const k of ['files', 'errorSignatures', 'keywords'] as const) if (has(k)) (f.triggers ??= {})[k] = lines(cells[k]);
  if (has('appliesTo')) {
    const out: AppliesTo[] = [];
    for (const l of lines(cells.appliesTo)) {
      const a = parseAppliesToLine(l);
      if (a) out.push(a);
      else errors.push(err('BAD_APPLIES_TO', `适用版本格式应为"包名 版本范围"：${l}`, { line: l }));
    }
    f.appliesTo = out;
  }
  if (has('evidence')) {
    const v = cells.evidence ?? '';
    if (!v) f.evidence = [];
    else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(v);
      } catch {
        errors.push(err('EVIDENCE_JSON', '证据不是有效的 JSON'));
      }
      if (parsed !== undefined) {
        const r = EvidenceSchema.safeParse(parsed);
        if (r.success) f.evidence = r.data;
        else errors.push(err('EVIDENCE_FORMAT', '证据格式无效：应为 [{"path": "..."}] 形式的数组'));
      }
    }
  }
  if (has('checkRule')) {
    const v = cells.checkRule ?? '';
    if (!v || v === 'null') f.checkRule = null;
    else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(v);
      } catch {
        errors.push(err('CHECK_RULE_JSON', '检查规则不是有效的 JSON'));
      }
      if (parsed !== undefined) {
        const r = validateRule(parsed);
        if (r.ok) f.checkRule = r.rule;
        else errors.push(err('CHECK_RULE_INVALID', `检查规则无效：${r.reason}`, { reason: r.reason }));
      }
    }
  }
  if (has('expiresAt')) {
    const v = cells.expiresAt ?? '';
    if (!v) f.expiresAt = null;
    else if (Number.isNaN(Date.parse(v))) errors.push(err('BAD_EXPIRES_AT', `到期时间无法识别：${v}`, { value: v }));
    else f.expiresAt = new Date(v).toISOString();
  }
  return { fields: f, errors, missingType, missingLanguages };
}

function sameCell(k: ColumnKey, sheet: string, sys: string): boolean {
  if (sheet === sys) return true;
  if (k === 'expiresAt' && sheet && sys) return Date.parse(sheet) === Date.parse(sys);
  if (k === 'evidence') return (sheet || '[]') === (sys || '[]');
  if (k === 'checkRule') return (sheet === 'null' ? '' : sheet) === (sys === 'null' ? '' : sys);
  return false;
}

/** 与系统里同编号条目比较：只比较表中出现的可导入列，双方都先规范化。before 为这些列的系统值。 */
export function diffColumns(db: Database, m: Memory, projectCode: string, cells: RowCells): { changed: ColumnKey[]; before: Partial<RowCells> } {
  const sys = memoryToCells(db, m, projectCode);
  const changed: ColumnKey[] = [];
  const before: Partial<RowCells> = {};
  for (const k of COMPARE) {
    if (cells[k] === undefined) continue;
    const v = normalizeCell(k, sys[k] ?? '');
    if (!sameCell(k, cells[k]!, v)) {
      changed.push(k);
      before[k] = v;
    }
  }
  return { changed, before };
}

/** 迁移行的状态：空 → active；能识别的中文 / 英文 / 原始码照用；其他 → null（该行报错）。 */
export function migrateStatus(cells: RowCells): ExportStatus | null {
  return cells.status ? parseStatus(cells.status) : 'active';
}

export interface RawRow { sheet: string; row: number; cells: RowCells }

export function collectRows(sheets: Awaited<ReturnType<typeof readWorkbook>>): { rows: RawRow[]; ignoredSheets: string[] } {
  const out: RawRow[] = [];
  const ignoredSheets: string[] = [];
  let recognised = 0;
  for (const sh of sheets) {
    const map: { idx: number; key: ColumnKey }[] = [];
    const seen = new Set<ColumnKey>();
    sh.header.forEach((h, idx) => {
      const k = headerKey(h);
      if (k && !seen.has(k)) {
        seen.add(k);
        map.push({ idx, key: k });
      }
    });
    if (!map.length) {
      ignoredSheets.push(sh.name);
      continue;
    }
    recognised++;
    sh.rows.forEach((r, i) => {
      if (r.every((v) => !String(v ?? '').trim())) return;
      const cells: RowCells = {};
      for (const { idx, key } of map) cells[key] = normalizeCell(key, r[idx] ?? '');
      out.push({ sheet: sh.name, row: i + 2, cells });
    });
  }
  if (!recognised) httpError(422, 'BAD_FILE', '文件中没有可识别表头的工作表');
  return { rows: out, ignoredSheets };
}

/**
 * 按表中项目代码找项目：先精确匹配；公共库内置代码（不分大小写）匹配内置公共库；
 * 否则不分大小写匹配，唯一则用之，多个 → ambiguous。
 */
export type ProjectMatch = { kind: 'found'; project: Project } | { kind: 'ambiguous'; codes: string[] } | { kind: 'none' };
export function matchProject(db: Database, code: string): ProjectMatch {
  const all = (db.query('select * from projects where lower(code) = lower(?)').all(code) as any[]).map(projectFromRow);
  const exact = all.find((p) => p.code === code);
  if (exact) return { kind: 'found', project: exact };
  const pub = getProject(db, publicProjectId(db))!;
  if (code.toLowerCase() === pub.code.toLowerCase()) return { kind: 'found', project: pub };
  if (all.length === 1) return { kind: 'found', project: all[0]! };
  if (all.length > 1) return { kind: 'ambiguous', codes: all.map((p) => p.code).sort() };
  return { kind: 'none' };
}

/**
 * 要校验 / 解析的列：新增 / 迁移为整行；修改 / 冲突只取与系统不同的列（没改的列不会写入，
 * 也不该因为系统里的旧值不合现行校验而挡住整个文件）。
 */
function cellsToParse(r: Pick<PlannedRow, 'cells' | 'changed'>, act: RowAction): RowCells {
  if (act === 'create' || act === 'migrate') return r.cells;
  const out: RowCells = {};
  for (const k of r.changed) out[k] = r.cells[k];
  return out;
}

/** 分类每一行，不改任何数据。 */
export function planRows(db: Database, raw: RawRow[]): Omit<ImportPreview, 'token' | 'expiresAt' | 'ignoredSheets'> {
  const idCount = new Map<string, number>();
  for (const r of raw) if (r.cells.id) idCount.set(r.cells.id, (idCount.get(r.cells.id) ?? 0) + 1);
  const projCache = new Map<string, ProjectMatch>();
  const projectOf = (code: string): ProjectMatch => {
    if (!projCache.has(code)) projCache.set(code, matchProject(db, code));
    return projCache.get(code)!;
  };
  /** 缺失项目按小写去重，保留首次出现的写法。 */
  const missingProjects = new Map<string, string>();
  /** 缺失的类型 / 语言也按小写去重（保留首次出现的写法），避免自动创建只差大小写的两项。 */
  const missingTypes = new Map<string, string>();
  const missingLanguages = new Map<string, string>();
  const counts: Record<RowAction, number> = { create: 0, migrate: 0, update: 0, unchanged: 0, conflict: 0, error: 0 };
  const rows: PlannedRow[] = [];

  for (const r of raw) {
    const c = r.cells;
    const id = c.id || null;
    const code = c.project ?? '';
    const planned: PlannedRow = { sheet: r.sheet, row: r.row, action: 'error', id, projectCode: code, title: c.title ?? '', changed: [], errors: [], cells: c };
    rows.push(planned);
    const fail = (e: RowError) => {
      planned.errors.push(e);
    };

    let proj: Project | null = null;
    if (id && idCount.get(id)! > 1) fail(err('DUPLICATE_ID', '同一编号在文件中重复出现', { id }));
    if (!code) fail(err('PROJECT_EMPTY', '项目代码为空'));
    else {
      const m = projectOf(code);
      if (m.kind === 'found') {
        proj = m.project;
        planned.projectCode = proj.code;
        if (proj.deletedAt) fail(err('PROJECT_DELETED', `项目已删除：${proj.code}（请先恢复）`, { project: proj.code }));
      } else if (m.kind === 'ambiguous') {
        fail(err('PROJECT_AMBIGUOUS', `项目代码只差大小写，无法确定：${m.codes.join('、')}`, { project: code, matches: m.codes.join(', ') }));
      } else if (!PROJECT_CODE_RE.test(code)) {
        fail(err('BAD_PROJECT_CODE', `项目代码格式不正确：${code}（只能用字母、数字、_ 和 -，最多 40 个字符）`, { project: code }));
      }
    }
    if (planned.errors.length) {
      counts.error++;
      continue;
    }

    let intended: Exclude<RowAction, 'error'>;
    const existing = id ? getMemory(db, id) : null;
    if (existing) {
      if (!proj || existing.projectId !== proj.id) {
        const actual = getProject(db, existing.projectId)?.code ?? existing.projectId;
        fail(err('OTHER_PROJECT', `编号属于另一个项目：${actual}（导入不跨项目移动）`, { project: actual }));
      } else if (existing.status === 'recycled' || existing.status === 'merged') {
        fail(err('ENTRY_REMOVED', '该条目已删除或已合并，不能通过导入修改', { status: existing.status }));
      }
      if (planned.errors.length) {
        counts.error++;
        continue;
      }
      planned.systemVersion = existing.version;
      if (c.title === undefined) planned.title = existing.title;
      const d = diffColumns(db, existing, proj!.code, c);
      if (!d.changed.length) {
        planned.action = 'unchanged';
        counts.unchanged++;
        continue;
      }
      planned.changed = d.changed;
      planned.before = d.before;
      const v = c.version ?? '';
      intended = /^\d+$/.test(v) && Number(v) >= existing.version ? 'update' : 'conflict';
    } else if (id) {
      if (!ULID_RE.test(id)) fail(err('BAD_ID', `编号格式不正确：${id}`, { id }));
      if (!migrateStatus(c)) fail(err('BAD_STATUS', `状态无法识别：${c.status}（迁移行只接受 已生效 / 待审核 / 已过期）`, { value: c.status ?? '' }));
      intended = 'migrate';
    } else {
      intended = 'create';
    }

    const parsed = parseRowCells(db, cellsToParse(planned, intended), intended === 'create' || intended === 'migrate');
    planned.errors.push(...parsed.errors);
    const otherErrors = planned.errors.length;
    if (parsed.missingType) {
      if (!missingTypes.has(parsed.missingType.toLowerCase())) missingTypes.set(parsed.missingType.toLowerCase(), parsed.missingType);
      fail(err('TYPE_MISSING', `类型不存在：${parsed.missingType}`, { name: parsed.missingType }));
    }
    if (parsed.missingLanguages.length) {
      for (const l of parsed.missingLanguages) if (!missingLanguages.has(l.toLowerCase())) missingLanguages.set(l.toLowerCase(), l);
      fail(err('LANGUAGE_MISSING', `语言不存在：${parsed.missingLanguages.join('、')}`, { names: parsed.missingLanguages.join(', ') }));
    }
    if (otherErrors === 0 && !proj && (intended === 'create' || intended === 'migrate')) {
      if (!missingProjects.has(code.toLowerCase())) missingProjects.set(code.toLowerCase(), code);
    }
    if (planned.errors.length) {
      if (otherErrors === 0) planned.actionIfCreated = intended as Exclude<RowAction, 'error' | 'unchanged'>;
      counts.error++;
      continue;
    }
    planned.action = intended;
    counts[intended]++;
  }
  return {
    counts,
    missingProjects: [...missingProjects.values()].sort(),
    missingTypes: [...missingTypes.values()].sort(),
    missingLanguages: [...missingLanguages.values()].sort(),
    rows,
  };
}

/** HTTP 响应用：unchanged 行省略 cells（服务端保存的预览保留完整数据供执行）。 */
export function previewForClient(p: ImportPreview): Omit<ImportPreview, 'rows'> & { rows: (Omit<PlannedRow, 'cells'> & { cells?: RowCells })[] } {
  return {
    ...p,
    rows: p.rows.map((r) => {
      if (r.action !== 'unchanged') return r;
      const { cells: _cells, ...rest } = r;
      return rest;
    }),
  };
}

// ---- 预览令牌：内存保存，10 分钟有效，惰性清理；按数据库实例隔离 ----

/**
 * 服务端保存的预览。执行时只用这里保存的解析结果（不再上传文件），令牌即绑定了预览时的文件内容，
 * 满足"确认时文件内容未变"（spec §5），因此不再另存文件哈希。
 */
export interface StoredPreview {
  preview: ImportPreview;
  actorId: Id;
  /** 过期时刻（毫秒时间戳）。 */
  expiresAt: number;
}
const stores = new WeakMap<Database, Map<string, StoredPreview>>();

function storeOf(db: Database, nowMs: number): Map<string, StoredPreview> {
  let m = stores.get(db);
  if (!m) stores.set(db, (m = new Map()));
  for (const [k, v] of m) if (v.expiresAt <= nowMs) m.delete(k);
  return m;
}

/** 查看令牌（不删除）：不存在、已过期或不属于 actorId → null。 */
export function peekPreview(db: Database, token: string, actorId: Id, now: Date): StoredPreview | null {
  const e = storeOf(db, now.getTime()).get(token);
  return e && e.actorId === actorId ? e : null;
}

/** 取出令牌（一次性，取到即删除）：不存在、已过期或不属于 actorId → null。 */
export function takePreview(db: Database, token: string, actorId: Id, now: Date): StoredPreview | null {
  const e = peekPreview(db, token, actorId, now);
  if (e) stores.get(db)!.delete(token);
  return e;
}

/** 读取上传的 xlsx 并分类每一行；不改任何数据。同一成员的新预览会让其旧令牌失效。 */
export async function previewImport(db: Database, bytes: Uint8Array, actor: Member, now: Date): Promise<ImportPreview> {
  if (bytes.byteLength > MAX_IMPORT_BYTES) httpError(422, 'TOO_LARGE', '文件超过 20 MB');
  const sheets = await readWorkbook(bytes);
  const { rows: raw, ignoredSheets } = collectRows(sheets);
  const plan = planRows(db, raw);
  const nowMs = now.getTime();
  const store = storeOf(db, nowMs);
  for (const [k, v] of store) if (v.actorId === actor.id) store.delete(k);
  const token = crypto.randomUUID();
  const expiresAt = nowMs + PREVIEW_TTL_MS;
  const preview: ImportPreview = { token, expiresAt: new Date(expiresAt).toISOString(), ...plan, ignoredSheets };
  store.set(token, { preview, actorId: actor.id, expiresAt });
  return preview;
}

/** 读取请求体，超过 max 字节（content-length 或实际字节数）→ 422 TOO_LARGE。 */
export async function readBodyLimited(req: Request, max: number = MAX_IMPORT_BYTES): Promise<Uint8Array> {
  const len = Number(req.headers.get('content-length') ?? '');
  if (Number.isFinite(len) && len > max) httpError(422, 'TOO_LARGE', '文件超过 20 MB');
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      httpError(422, 'TOO_LARGE', '文件超过 20 MB');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    out.set(ch, off);
    off += ch.byteLength;
  }
  return out;
}

// ---- 执行导入 ----

export interface ApplyOptions { createProjects: boolean; createCatalog: boolean; overwriteConflicts: boolean }
export interface ApplyResult {
  created: number;
  migrated: number;
  updated: number;
  skipped: number;
  projectsCreated: string[];
  typesCreated: string[];
  languagesCreated: string[];
  /** 预览之后系统里被他人改过（或新出现 / 已删除）的行：一律跳过（也计入 skipped），即使勾选了覆盖冲突；应提示重新预览。 */
  staleSkipped: number;
  staleRows: { sheet: string; row: number; id: Id | null }[];
}

/** 422 PREVIEW_HAS_ERRORS 响应里的一行：仍有问题的行（不含 cells）；needs 为该行可通过勾选哪些选项变为可导入。 */
export type BlockedRow = Omit<PlannedRow, 'cells'> & { needs: ('createProjects' | 'createCatalog')[] };

/** 执行到某一行时失败（已整体回滚）：响应里带工作表、行号与原始原因，页面据此本地化展示。 */
export class ImportRowError extends HttpError {
  constructor(status: number, code: string, message: string, public sheet: string, public row: number, public detail: string) {
    super(status, code, message);
  }
}

/** 有不能导入的行：什么都没改；令牌保留（勾选选项后可直接重试）。 */
export class ImportBlockedError extends HttpError {
  constructor(public rows: BlockedRow[]) {
    super(422, 'PREVIEW_HAS_ERRORS', `有 ${rows.length} 行无法导入：请修正后重新预览，或勾选自动创建项目 / 类型和语言`);
  }
}

/** 默认类型（流水线的兜底类型"项目知识"；不存在时取排序最前的非个人类型）：自动创建的类型沿用其审批方式与阈值。 */
function defaultType(db: Database): MemoryType | null {
  return getTypeByName(db, '项目知识') ?? listTypes(db).find((t) => !t.personal) ?? null;
}

const EMPTY_BODY: Memory['body'] = { problem: '', cause: '', attempts: '', solution: '', verification: '', limits: '' };
const EMPTY_TRIGGERS: Memory['triggers'] = { files: [], errorSignatures: [], keywords: [] };
const uniq = <T>(xs: T[]): T[] => [...new Set(xs)];

/** 只把 changed 列写进补丁；正文 / 触发条件按字段合并到系统原值上。 */
function patchFor(cur: Memory, changed: ColumnKey[], f: ParsedFields): MemoryPatch {
  const p: MemoryPatch = {};
  for (const k of changed) {
    switch (k) {
      case 'type': p.typeId = f.typeId!; break;
      case 'languages': p.languageIds = uniq(f.languageIds ?? []); break;
      case 'tags': p.tags = f.tags ?? []; break;
      case 'title': p.title = f.title!; break;
      case 'summary': p.summary = f.summary!; break;
      case 'problem': case 'cause': case 'attempts': case 'solution': case 'verification': case 'limits':
        p.body = { ...(p.body ?? cur.body), [k]: f.body?.[k] ?? '' };
        break;
      case 'files': case 'errorSignatures': case 'keywords':
        p.triggers = { ...(p.triggers ?? cur.triggers), [k]: f.triggers?.[k] ?? [] };
        break;
      case 'appliesTo': p.appliesTo = f.appliesTo ?? []; break;
      case 'evidence': p.evidence = f.evidence ?? []; break;
      case 'checkRule': p.checkRule = f.checkRule ?? null; break;
      case 'expiresAt': p.expiresAt = f.expiresAt ?? null; break;
      default: break;
    }
  }
  return p;
}

/**
 * 按预览令牌执行导入（同步；整个写入在一个事务里，变更事件在提交后统一触发）。
 * - 令牌不存在 / 过期 / 不属于该成员 → 410 PREVIEW_EXPIRED（令牌不动）。
 * - 执行前用当前数据重新分类一遍预览里的行。预览之后系统里被改过的条目（系统版本与预览时不同，含预览后新出现 / 被删除）
 *   一律跳过并计入 staleSkipped——即使勾选了覆盖冲突，因为管理员没看到那次修改。
 * - 实际要执行的行里仍有不能导入的（错误行，或缺项目 / 类型 / 语言但没勾选对应选项）→ 422 PREVIEW_HAS_ERRORS
 *   （ImportBlockedError，带行列表），什么都不改，令牌保留。会被跳过的行（无变化、未勾选覆盖的冲突、预览后被改过的）不阻塞。
 * - 只创建实际要执行的行用到的项目 / 类型 / 语言。
 * - 执行中任何一行失败 → 整体回滚、不触发任何变更事件，报错里带工作表与行号；令牌保留。
 * - 成功后令牌作废。
 */
export function applyImport(db: Database, token: string, opts: ApplyOptions, actor: Member, now: Date): ApplyResult {
  const stored = peekPreview(db, token, actor.id, now);
  if (!stored) httpError(410, 'PREVIEW_EXPIRED', '预览已过期或已失效（同一管理员的新预览会使旧预览失效），请重新预览');

  const result = deferEmits(db, () => db.transaction(() => {
    const out: ApplyResult = {
      created: 0, migrated: 0, updated: 0, skipped: 0, projectsCreated: [], typesCreated: [], languagesCreated: [], staleSkipped: 0, staleRows: [],
    };
    // 1. 用当前数据重新分类（读写都在同一事务里，期间不会有别的写入插进来）
    const old = stored.preview.rows;
    const plan = planRows(db, old.map((r) => ({ sheet: r.sheet, row: r.row, cells: r.cells })));
    const missingProj = new Set(plan.missingProjects.map((c) => c.toLowerCase()));
    const blocked: BlockedRow[] = [];
    const exec: { r: PlannedRow; act: 'create' | 'migrate' | 'update' }[] = [];
    const needProjects = new Map<string, string>(); // 小写 → 首次出现的写法
    const needTypes = new Map<string, string>(); // 小写 → 首次出现的写法
    const needLanguages = new Map<string, string>();
    plan.rows.forEach((r, i) => {
      // 预览之后系统里这条变了：跳过（现在与表格一致的除外——那就是普通的无变化）
      if (old[i]!.systemVersion !== r.systemVersion && r.action !== 'unchanged') {
        out.skipped++;
        out.staleSkipped++;
        out.staleRows.push({ sheet: r.sheet, row: r.row, id: r.id });
        return;
      }
      if (r.action === 'error' && !r.actionIfCreated) {
        const { cells: _c, ...rest } = r;
        blocked.push({ ...rest, needs: [] });
        return;
      }
      // 只因缺类型 / 语言而报错的行，按它在自动创建后的动作处理
      const act = r.action === 'error' ? r.actionIfCreated! : r.action;
      if (act === 'unchanged' || (act === 'conflict' && !opts.overwriteConflicts)) {
        out.skipped++;
        return;
      }
      // 到这里的行都会执行，它缺的项目 / 类型 / 语言才需要创建
      const needs: BlockedRow['needs'] = [];
      const projectMissing = (act === 'create' || act === 'migrate') && missingProj.has(r.projectCode.toLowerCase());
      if (r.actionIfCreated) needs.push('createCatalog');
      if (projectMissing) needs.push('createProjects');
      const unmet = needs.filter((n) => !opts[n]);
      if (unmet.length) {
        const { cells: _c, ...rest } = r;
        const errors = unmet.includes('createProjects')
          ? [...r.errors, err('PROJECT_MISSING', `项目不存在：${r.projectCode}（可自动创建）`, { project: r.projectCode })]
          : r.errors;
        blocked.push({ ...rest, errors, needs });
        return;
      }
      if (projectMissing && !needProjects.has(r.projectCode.toLowerCase())) needProjects.set(r.projectCode.toLowerCase(), r.projectCode);
      if (r.actionIfCreated) {
        const parsed = parseRowCells(db, cellsToParse(r, act), act === 'create' || act === 'migrate');
        if (parsed.missingType && !needTypes.has(parsed.missingType.toLowerCase())) needTypes.set(parsed.missingType.toLowerCase(), parsed.missingType);
        for (const l of parsed.missingLanguages) if (!needLanguages.has(l.toLowerCase())) needLanguages.set(l.toLowerCase(), l);
      }
      exec.push({ r, act: act === 'conflict' ? 'update' : act });
    });
    if (blocked.length) throw new ImportBlockedError(blocked);

    // 2. 按需创建项目 / 类型 / 语言（阻塞检查通过说明对应选项都已勾选）
    for (const code of [...needProjects.values()].sort()) {
      createProject(db, { code, name: code }, now);
      out.projectsCreated.push(code);
    }
    const def = defaultType(db);
    for (const name of [...needTypes.values()].sort()) {
      createType(db, { name, approval: def?.approval ?? 'approver', threshold: def?.threshold ?? 85 });
      out.typesCreated.push(name);
    }
    for (const name of [...needLanguages.values()].sort()) {
      createLanguage(db, name);
      out.languagesCreated.push(name);
    }

    // 3. 逐行执行（与管理员手动编辑同一条路径：insertMemory / updateMemory）
    const who = actorOf(actor);
    const projCache = new Map<string, Project>();
    const projectFor = (code: string): Project => {
      const key = code.toLowerCase();
      if (!projCache.has(key)) {
        const m = matchProject(db, code);
        if (m.kind !== 'found') throw new Error(`项目无法匹配：${code}`);
        projCache.set(key, m.project);
      }
      return projCache.get(key)!;
    };
    const authorCache = new Map<string, Id>();
    const authorFor = (name: string | undefined): Id => {
      if (!name) return actor.id;
      if (!authorCache.has(name)) {
        const m = db.query('select id from members where name = ?').get(name) as { id: Id } | null;
        authorCache.set(name, m?.id ?? actor.id);
      }
      return authorCache.get(name)!;
    };

    // 全文索引：要修改的条目一次性删掉旧索引行（memory_id 不是索引列，逐条删除每次都扫描整张表），
    // updateMemory 随后只插入新行。都在同一事务里，回滚时一并恢复。
    const updateIds = exec.filter((x) => x.act === 'update').map((x) => x.r.id!);
    if (updateIds.length) db.run('delete from memory_fts where memory_id in (select value from json_each(?))', [JSON.stringify(updateIds)]);

    for (const { r, act } of exec) {
      try {
        const required = act === 'create' || act === 'migrate';
        const parsed = parseRowCells(db, cellsToParse(r, act), required);
        if (parsed.errors.length || parsed.missingType || parsed.missingLanguages.length) {
          throw new Error(parsed.errors.map((e) => e.message).join('；') || '类型 / 语言不存在');
        }
        const f = parsed.fields;
        if (required) {
          const type = getType(db, f.typeId!);
          const status = act === 'migrate' ? (migrateStatus(r.cells) ?? 'active') : 'active';
          const input: NewMemory = {
            projectId: projectFor(r.projectCode).id,
            typeId: f.typeId!,
            languageIds: uniq(f.languageIds ?? []),
            tags: f.tags ?? [],
            title: f.title!,
            summary: f.summary!,
            body: { ...EMPTY_BODY, ...f.body },
            triggers: { ...EMPTY_TRIGGERS, ...f.triggers },
            appliesTo: f.appliesTo ?? [],
            status,
            authorId: authorFor(r.cells.author),
            tool: null,
            source: { kind: 'import', ref: 'xlsx' },
            evidence: f.evidence ?? [],
            // 管理员导入等同手动录入、不经 AI 审查：入库审查分记为该类型的通过线（健康分的审查部分据此起步）
            review: { score: type?.threshold ?? 85, comments: '由管理员通过 xlsx 导入', model: '' },
            threadId: null,
            mergedInto: null,
            approvedBy: status === 'pending' ? null : actor.id,
            // 新增：表中留空时按类型的到期天数计算（与正常入库一致）；迁移：照搬表中值
            expiresAt: act === 'create' ? (f.expiresAt || expiresAtFor(type, now)) : (f.expiresAt ?? null),
            checkRule: f.checkRule ?? null,
          };
          insertMemory(db, input, who, now, act === 'migrate' ? { id: r.id! } : {});
          if (act === 'create') out.created++;
          else out.migrated++;
        } else {
          const cur = getMemory(db, r.id!)!;
          updateMemory(db, cur.id, patchFor(cur, r.changed, f), cur.version, who, now, { ftsFresh: true });
          out.updated++;
        }
      } catch (e) {
        const where = `工作表 ${r.sheet} 第 ${r.row} 行`;
        if (e instanceof HttpError) throw new ImportRowError(e.status, e.code, `${where}：${e.message}`, r.sheet, r.row, e.message);
        // 非预期异常（多半是缺陷）：app.onError 不记录 HttpError，这里先留下服务端日志
        console.error('[transfer] apply failed', where, e);
        const detail = String((e as Error)?.message ?? e);
        throw new ImportRowError(500, 'IMPORT_FAILED', `${where}执行失败：${detail}（已全部回滚）`, r.sheet, r.row, detail);
      }
    }

    audit(db, { actor: who, action: 'transfer:import', target: 'transfer', before: null, after: out }, now);
    return out;
  })());

  takePreview(db, token, actor.id, now);
  return result;
}
