export type ColumnKey =
  | 'id' | 'project' | 'version' | 'status' | 'type' | 'languages' | 'tags' | 'title' | 'summary'
  | 'problem' | 'cause' | 'attempts' | 'solution' | 'verification' | 'limits' | 'files'
  | 'errorSignatures' | 'keywords' | 'appliesTo' | 'evidence' | 'checkRule' | 'expiresAt'
  | 'author' | 'updatedAt';

export const COLUMNS: { key: ColumnKey; zh: string; en: string; importable: boolean }[] = [
  { key: 'id', zh: '编号', en: 'ID', importable: true },
  { key: 'project', zh: '项目', en: 'Project', importable: true },
  { key: 'version', zh: '版本', en: 'Version', importable: false },
  { key: 'status', zh: '状态', en: 'Status', importable: false },
  { key: 'type', zh: '类型', en: 'Type', importable: true },
  { key: 'languages', zh: '语言', en: 'Languages', importable: true },
  { key: 'tags', zh: '标签', en: 'Tags', importable: true },
  { key: 'title', zh: '标题', en: 'Title', importable: true },
  { key: 'summary', zh: '摘要', en: 'Summary', importable: true },
  { key: 'problem', zh: '问题', en: 'Problem', importable: true },
  { key: 'cause', zh: '原因', en: 'Cause', importable: true },
  { key: 'attempts', zh: '尝试过', en: 'Attempts', importable: true },
  { key: 'solution', zh: '解决办法', en: 'Solution', importable: true },
  { key: 'verification', zh: '验证', en: 'Verification', importable: true },
  { key: 'limits', zh: '限制', en: 'Limits', importable: true },
  { key: 'files', zh: '相关文件', en: 'Files', importable: true },
  { key: 'errorSignatures', zh: '报错特征', en: 'Error signatures', importable: true },
  { key: 'keywords', zh: '关键词', en: 'Keywords', importable: true },
  { key: 'appliesTo', zh: '适用版本', en: 'Applies to', importable: true },
  { key: 'evidence', zh: '证据', en: 'Evidence', importable: true },
  { key: 'checkRule', zh: '检查规则', en: 'Check rule', importable: true },
  { key: 'expiresAt', zh: '到期时间', en: 'Expires at', importable: true },
  { key: 'author', zh: '作者', en: 'Author', importable: false },
  { key: 'updatedAt', zh: '更新时间', en: 'Updated at', importable: false },
];

export type RowCells = Partial<Record<ColumnKey, string>>;

const HEADER_MAP = new Map<string, ColumnKey>();
for (const c of COLUMNS) {
  HEADER_MAP.set(c.zh.toLowerCase(), c.key);
  HEADER_MAP.set(c.en.toLowerCase(), c.key);
}

export function headerKey(text: string): ColumnKey | null {
  return HEADER_MAP.get(String(text).trim().toLowerCase()) ?? null;
}

const LINE_COLS = new Set<ColumnKey>(['languages', 'tags', 'files', 'errorSignatures', 'keywords', 'appliesTo']);
const JSON_COLS = new Set<ColumnKey>(['evidence', 'checkRule']);

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeys(o[k])]));
  }
  return v;
}

export function normalizeCell(key: ColumnKey, v: string): string {
  let s = String(v ?? '').replace(/\r\n?/g, '\n').trim();
  if (LINE_COLS.has(key)) {
    s = s.split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
  } else if (JSON_COLS.has(key) && s !== '') {
    try {
      s = JSON.stringify(sortKeys(JSON.parse(s)));
    } catch {
      // invalid JSON stays as-is; callers report it as a row error
    }
  }
  return s;
}

export type ExportStatus = 'active' | 'pending' | 'expired';
const STATUS_LABELS: Record<ExportStatus, { zh: string; en: string }> = {
  active: { zh: '已生效', en: 'Active' },
  pending: { zh: '待审核', en: 'Pending' },
  expired: { zh: '已过期', en: 'Expired' },
};

export function statusLabel(status: string, lang: 'zh' | 'en'): string {
  return STATUS_LABELS[status as ExportStatus]?.[lang] ?? status;
}

/** 接受中文、英文（不分大小写）和原始状态码；其他返回 null。 */
export function parseStatus(text: string): ExportStatus | null {
  const t = String(text ?? '').trim().toLowerCase();
  for (const [k, v] of Object.entries(STATUS_LABELS)) {
    if (t === '待审批') return 'pending';
    if (t === k || t === v.zh || t === v.en.toLowerCase()) return k as ExportStatus;
  }
  return null;
}
